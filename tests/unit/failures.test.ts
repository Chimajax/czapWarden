import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockAnalyzer } from "../../src/analyzer/index.js";
import { LlmAnalyzer, type ChatClient } from "../../src/analyzer/llm.js";
import { loadConfig } from "../../src/config.js";
import { OctokitApi, withRetry, type GhApi } from "../../src/github/api.js";
import { GitHubReviewer } from "../../src/github/reviewer.js";
import { GitHubSource } from "../../src/github/source.js";
import { KillSwitch } from "../../src/killswitch.js";
import { reviewOnce, type PollerDeps } from "../../src/poller.js";
import { TraceWriter } from "../../src/trace/index.js";

const timeout = () =>
  Object.assign(new Error("Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms)"), { status: 500 });

function deps(api: Partial<GhApi>, analyzer?: PollerDeps["makeAnalyzer"]) {
  const dir = mkdtempSync(join(tmpdir(), "czap-fail-"));
  const cfg = loadConfig({ KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir } as any);
  const log = { posts: 0 };
  const full: GhApi = {
    listOpenPulls: async () => ({ prs: [], httpStatus: 200 }),
    getPull: async () => ({ title: "t", body: "", headSha: "abc1234567", author: "x" }),
    listFiles: async () => [{ filename: "a.sol", status: "added", patch: "@@ -0,0 +1 @@\n+x" }],
    listCommentBodies: async () => [],
    createReview: async () => void log.posts++,
    createIssueComment: async () => void log.posts++,
    ...api,
  };
  const session = new TraceWriter(dir, "session");
  const d: PollerDeps = {
    cfg,
    session,
    kill: new KillSwitch(cfg.KILL_FILE),
    source: new GitHubSource(full),
    makeReviewer: (n, sha) => new GitHubReviewer(full, n, sha),
    makeAnalyzer: analyzer ?? (() => new MockAnalyzer({ summary: "s", findings: [] })),
    newTrace: (l) => new TraceWriter(dir, l),
  };
  const events = (f = session.path) =>
    readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { d, log, dir, events };
}

describe("failed polls are errors, never '0 PRs / completed'", () => {
  it("GitHub always timing out: error event with reason, status error, exit 1, no poll event", async () => {
    const t = deps({ listOpenPulls: async () => { throw timeout(); } });
    const r = await reviewOnce(t.d);
    expect(r).toEqual({ status: "error", exitCode: 1 });
    const ev = t.events();
    const err = ev.find((e) => e.type === "error");
    expect(err.where).toBe("poll");
    expect(err.message).toContain("Connect Timeout");
    expect(ev.at(-1)).toMatchObject({ type: "session_end", status: "error" });
    expect(ev.some((e) => e.type === "poll")).toBe(false);
    expect(ev.some((e) => e.type === "session_end" && e.status === "completed")).toBe(false);
  });
  it("a genuinely empty repo is still completed with reviews=0 (and says so)", async () => {
    const t = deps({});
    expect(await reviewOnce(t.d)).toEqual({ status: "completed", exitCode: 0 });
    expect(t.events().find((e) => e.type === "poll")).toMatchObject({ open: 0 });
  });
  it("LLM client always timing out: run error, nothing posted, session error, exit 1", async () => {
    const client: ChatClient = {
      chat: { completions: { async create() { throw Object.assign(new Error("Request timed out."), { name: "APIConnectionTimeoutError" }); } } },
    };
    const t = deps(
      { listOpenPulls: async () => ({ prs: [{ number: 3, title: "t", headSha: "abc1234567" }], httpStatus: 200 }) },
      (trace) => new LlmAnalyzer({ client, model: "m", maxTokensPerRun: 60000, trace }),
    );
    const r = await reviewOnce(t.d);
    expect(r).toEqual({ status: "error", exitCode: 1 });
    expect(t.log.posts).toBe(0);
    const reviewTrace = readdirSync(t.dir).find((n) => n.includes("pr3"))!;
    const rev = t.events(join(t.dir, reviewTrace));
    expect(rev.find((e) => e.type === "error").message).toContain("timed out");
    expect(rev.at(-1)).toMatchObject({ type: "run_end", status: "error" });
    expect(t.events().at(-1)).toMatchObject({ type: "session_end", status: "error" });
  });
  it("kill during a failing call is reported as killed, not error", async () => {
    const t = deps({ listOpenPulls: async () => { t.d.kill.trigger(); throw timeout(); } });
    expect(await reviewOnce(t.d)).toEqual({ status: "killed", exitCode: 1 });
  });
});

describe("withRetry", () => {
  it("3 retries = 4 attempts with 1x/2x/4x backoff, then a clear error (no fake result)", async () => {
    let n = 0;
    const delays: number[] = [];
    await expect(
      withRetry(async () => { n++; throw timeout(); }, { baseMs: 1, onRetry: (i) => delays.push(i.delayMs) }),
    ).rejects.toThrow(/failed after 4 attempts: Connect Timeout/);
    expect(n).toBe(4);
    expect(delays).toEqual([1, 2, 4]);
  });
  it("does not retry once the kill signal aborted (octokit maps aborts to 500)", async () => {
    const ctl = new AbortController();
    let n = 0;
    await expect(withRetry(async () => { n++; ctl.abort(); throw timeout(); }, { baseMs: 1, stop: ctl.signal })).rejects.toThrow();
    expect(n).toBe(1);
  });
});

describe("OctokitApi against an unresponsive server (real timeout path)", () => {
  const hang = async () => {
    const hits = { n: 0 };
    const srv = createServer(() => { hits.n++; /* never respond */ });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    return { hits, baseUrl, close: () => { srv.closeAllConnections(); srv.close(); } };
  };
  it("times out each attempt, retries, then throws instead of returning []", async () => {
    const s = await hang();
    const retries: number[] = [];
    const api = new OctokitApi("tok", "o/r", { baseUrl: s.baseUrl, timeoutMs: 150, retryBaseMs: 5, onRetry: (i) => retries.push(i.attempt) });
    try {
      await expect(api.listOpenPulls()).rejects.toThrow(/failed after 4 attempts/);
      expect(s.hits.n).toBe(4);
      expect(retries).toEqual([1, 2, 3]);
    } finally {
      s.close();
    }
  }, 15000);
  it("does not retry writes (a timed-out POST may have landed)", async () => {
    const s = await hang();
    const api = new OctokitApi("tok", "o/r", { baseUrl: s.baseUrl, timeoutMs: 150, retryBaseMs: 5 });
    try {
      await expect(api.createIssueComment(1, "x")).rejects.toThrow();
      expect(s.hits.n).toBe(1);
    } finally {
      s.close();
    }
  }, 15000);
});

describe("OctokitApi: a flaky non-list response is retried, never treated as empty", () => {
  it("non-JSON 200 twice, then a real list => retried and returned", async () => {
    let hits = 0;
    const srv = createServer((_req, res) => {
      hits++;
      if (hits <= 2) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>proxy page</html>");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ number: 4, title: "t", head: { sha: "abc1234" } }]));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const api = new OctokitApi("tok", "o/r", { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, timeoutMs: 2000, retryBaseMs: 5 });
    try {
      const out = await api.listOpenPulls();
      expect(out.prs).toEqual([{ number: 4, title: "t", headSha: "abc1234" }]);
      expect(out.httpStatus).toBe(200);
      expect(hits).toBe(3);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
  it("always non-list => throws with status and type, never returns []", async () => {
    const srv = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("nope"); });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const api = new OctokitApi("tok", "o/r", { baseUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, timeoutMs: 2000, retryBaseMs: 2 });
    try {
      await expect(api.listOpenPulls()).rejects.toThrow(/non-list response \(HTTP 200, string\)/);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});
