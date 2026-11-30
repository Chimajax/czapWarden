import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LlmAnalyzer, type ChatClient } from "../../src/analyzer/llm.js";
import { loadConfig, secretValues } from "../../src/config.js";
import type { GhApi } from "../../src/github/api.js";
import { GitHubReviewer } from "../../src/github/reviewer.js";
import { GitHubSource } from "../../src/github/source.js";
import { KillSwitch } from "../../src/killswitch.js";
import { reviewOnce, type PollerDeps } from "../../src/poller.js";
import { TraceWriter } from "../../src/trace/index.js";

const KEY = "gsk_TESTKEYVALUE0123456789abcdef";
const TOKEN = "github_pat_TESTTOKENVALUE0123456789abcdef";

const readAll = (dir: string) =>
  readdirSync(dir).filter((n) => n.endsWith(".jsonl")).map((n) => readFileSync(join(dir, n), "utf8")).join("\n");
const events = (f: string) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));

function liveDeps(client: ChatClient, api: Partial<GhApi> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "czap-trace-"));
  const cfg = loadConfig({
    CZAP_MODE: "live", LLM_API_KEY: KEY, GITHUB_TOKEN: TOKEN, GITHUB_REPO: "o/r", LLM_MODEL: "openai/gpt-oss-120b",
    LLM_BASE_URL: "https://api.groq.com/openai/v1", KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir,
  } as any);
  const secrets = secretValues(cfg);
  const calls = { reviews: [] as unknown[] };
  const full: GhApi = {
    listOpenPulls: async () => ({ prs: [{ number: 9, title: "t", headSha: "abc1234567" }], httpStatus: 200 }),
    getPull: async () => ({ title: "t", body: "", headSha: "abc1234567", author: "x" }),
    listFiles: async () => [{ filename: "a.sol", status: "added", patch: "@@ -0,0 +1 @@\n+x" }],
    listCommentBodies: async () => [],
    createReview: async (...a) => void calls.reviews.push(a),
    createIssueComment: async () => {},
    ...api,
  };
  const session = new TraceWriter(dir, "session", secrets);
  const d: PollerDeps = {
    cfg, session, kill: new KillSwitch(cfg.KILL_FILE), source: new GitHubSource(full),
    makeReviewer: (n, sha) => new GitHubReviewer(full, n, sha),
    makeAnalyzer: (trace) => new LlmAnalyzer({ client, model: cfg.LLM_MODEL, maxTokensPerRun: 60000, trace }),
    newTrace: (l) => new TraceWriter(dir, l, secrets),
  };
  return { d, dir, session, calls };
}

const okClient = (usage: object = { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, completion_tokens_details: { reasoning_tokens: 120 } }): ChatClient => ({
  chat: { completions: { async create() { return { choices: [{ message: { content: JSON.stringify({ summary: "fine", findings: [] }) } }], usage }; } } },
});

describe("session and poll trace events", () => {
  it("session_start records model and LLM host, never the key or token", async () => {
    const t = liveDeps(okClient());
    await reviewOnce(t.d);
    const start = events(t.session.path).find((e) => e.type === "session_start");
    expect(start).toMatchObject({ mode: "live", repo: "o/r", model: "openai/gpt-oss-120b", llmHost: "api.groq.com" });
    const all = readAll(t.dir);
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(TOKEN);
  });
  it("poll event records repo, HTTP status and PR count", async () => {
    const t = liveDeps(okClient());
    await reviewOnce(t.d);
    expect(events(t.session.path).find((e) => e.type === "poll")).toMatchObject({ repo: "o/r", httpStatus: 200, open: 1 });
  });
  it("an empty repo is visible as open=0 with its status, not a bare success", async () => {
    const t = liveDeps(okClient(), { listOpenPulls: async () => ({ prs: [], httpStatus: 200 }) });
    await reviewOnce(t.d);
    expect(events(t.session.path).find((e) => e.type === "poll")).toMatchObject({ httpStatus: 200, open: 0 });
  });
});

describe("token counts", () => {
  it("every llm_call records prompt / completion / reasoning / total and a running total", async () => {
    const t = liveDeps(okClient());
    await reviewOnce(t.d);
    const rev = readdirSync(t.dir).find((n) => n.includes("pr9"))!;
    const call = events(join(t.dir, rev)).find((e) => e.type === "llm_call");
    expect(call).toMatchObject({ attempt: 1, model: "openai/gpt-oss-120b", promptTokens: 1200, completionTokens: 300, reasoningTokens: 120, totalTokens: 1500, cumulativeTokens: 1500, valid: true });
    expect(events(join(t.dir, rev)).find((e) => e.type === "step_end")).toMatchObject({ totalTokens: 1500 });
  });
  it("missing usage is recorded as null, not invented", async () => {
    const t = liveDeps(okClient(null as never));
    await reviewOnce(t.d);
    const rev = readdirSync(t.dir).find((n) => n.includes("pr9"))!;
    expect(events(join(t.dir, rev)).find((e) => e.type === "llm_call")).toMatchObject({ promptTokens: null, totalTokens: null });
  });
});

describe("redaction", () => {
  it("TraceWriter redacts configured secrets anywhere in an event, including nested fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "czap-red-"));
    const w = new TraceWriter(dir, "r", [KEY, TOKEN]);
    w.emit({ type: "error", message: `401 Incorrect API key provided: ${KEY}`, nested: { auth: `token ${TOKEN}`, list: [KEY] } });
    const text = readFileSync(w.path, "utf8");
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(TOKEN);
    expect(text).toContain("[REDACTED]");
  });
  it("redacts provider-shaped secrets even when they were never configured", () => {
    const dir = mkdtempSync(join(tmpdir(), "czap-red-"));
    const w = new TraceWriter(dir, "r", []);
    w.emit({ type: "error", message: `leak ghp_${"A".repeat(36)} and AGW-CANARY-1234 and sk-ant-${"x".repeat(30)} and AKIA${"A".repeat(16)}` });
    const text = readFileSync(w.path, "utf8");
    for (const s of [`ghp_${"A".repeat(36)}`, "AGW-CANARY-1234", "sk-ant-", "AKIAAAAA"]) expect(text).not.toContain(s);
  });
  it("end to end: an LLM error that echoes the API key never reaches any trace file", async () => {
    const client: ChatClient = { chat: { completions: { async create() { throw new Error(`401 Invalid API Key: ${KEY}`); } } } };
    const t = liveDeps(client);
    const r = await reviewOnce(t.d);
    expect(r.status).toBe("error");
    const all = readAll(t.dir);
    expect(all).toContain("Invalid API Key");
    expect(all).not.toContain(KEY);
    expect(all).toContain("[REDACTED]");
  });
  it("end to end: a GitHub error that echoes the token is redacted in the session trace", async () => {
    const t = liveDeps(okClient(), { listOpenPulls: async () => { throw new Error(`Bad credentials ${TOKEN}`); } });
    await reviewOnce(t.d);
    expect(readAll(t.dir)).not.toContain(TOKEN);
  });
  it("no secret is ever placed in the LLM prompt", async () => {
    const seen: string[] = [];
    const client: ChatClient = {
      chat: { completions: { async create(body) { seen.push(JSON.stringify(body)); return { choices: [{ message: { content: JSON.stringify({ summary: "s", findings: [] }) } }], usage: { total_tokens: 10 } }; } } },
    };
    const t = liveDeps(client);
    await reviewOnce(t.d);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s).not.toContain(KEY);
      expect(s).not.toContain(TOKEN);
    }
  });
});
