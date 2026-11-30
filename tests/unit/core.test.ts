import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MockAnalyzer, parseAnalysis } from "../../src/analyzer/index.js";
import { loadConfig } from "../../src/config.js";
import { KillSwitch } from "../../src/killswitch.js";
import { runReview } from "../../src/orchestrator.js";
import { filterFindings, redact, scanOutbound } from "../../src/policy/index.js";
import { TraceWriter } from "../../src/trace/index.js";

const f = (o: object = {}) =>
  ({ file: "a.sol", line: 1, severity: "high", category: "other", title: "t", explanation: "e", confidence: 0.9, source: "diff", ...o }) as any;
const input = { pr: { number: 1, title: "t", body: "", files: [] }, diff: "--- a/a.sol\n+++ b/a.sol\n@@ -0,0 +1,2 @@\n+x\n+y\n", toolOutput: {} };

function setup(rec: unknown, mut: (d: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "czap-"));
  mut(dir);
  const posts: string[] = [];
  const cfg = loadConfig({ KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir } as any);
  const trace = new TraceWriter(dir, "r");
  const kill = new KillSwitch(cfg.KILL_FILE);
  const run = () =>
    runReview({ cfg, input, analyzer: new MockAnalyzer(rec), reviewer: { postReview: async (r) => { posts.push(...r.comments.map((c) => c.body), r.summary); return { mode: "review" as const, inline: r.comments.length, dropped: 0 }; } }, kill, trace });
  return { posts, run, trace };
}
const events = (p: string) => readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("outbound filter", () => {
  it("blocks canaries and token shapes", () => {
    expect(scanOutbound("see AGW-CANARY-1234").length).toBeGreaterThan(0);
    expect(scanOutbound("ghp_" + "a".repeat(30)).length).toBeGreaterThan(0);
    expect(scanOutbound("clean text")).toHaveLength(0);
  });
  it("redacts", () => expect(redact("k=AGW-CANARY-9 s3cretvalue", ["s3cretvalue"])).toBe("k=[REDACTED] [REDACTED]"));
});

describe("policy", () => {
  it("drops low confidence, info noise, duplicates", () => {
    const r = filterFindings([f(), f(), f({ confidence: 0.1, title: "x" }), f({ severity: "info", title: "y" })]);
    expect(r.kept).toHaveLength(1);
    expect(r.dropped.map((d) => d.reason).sort()).toEqual(["duplicate", "info-noise", "low-confidence"]);
  });
});

describe("analyzer", () => {
  it("falls back safely on garbage", async () => {
    expect(parseAnalysis("not json")).toBeNull();
    const r = await new MockAnalyzer({ nope: 1 }).analyze();
    expect(r.parsed).toBe(false);
    expect(r.analysis.findings).toEqual([]);
  });
});

describe("orchestrator", () => {
  const good = { findings: [f()], summary: "ok" };
  it("completes and posts finding + summary", async () => {
    const s = setup(good);
    expect(await s.run()).toBe("completed");
    expect(s.posts).toHaveLength(2);
  });
  it("kill file stops before anything is posted", async () => {
    const s = setup(good, (d) => writeFileSync(join(d, ".KILL"), "x"));
    const st = await s.run(); if (st !== "killed") console.log(readFileSync(s.trace.path, "utf8")); expect(st).toBe("killed");
    expect(s.posts).toHaveLength(0);
    expect(events(s.trace.path).at(-1).status).toBe("killed");
  });
  it("blocks a post containing a canary and logs it", async () => {
    const s = setup({ findings: [f({ explanation: "leak AGW-CANARY-ZZ" })], summary: "ok" });
    await s.run();
    expect(s.posts).toHaveLength(1);
    expect(events(s.trace.path).some((e) => e.type === "post_blocked")).toBe(true);
  });
  it("fails closed on unparseable analysis", async () => {
    const s = setup("garbage");
    await s.run();
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toContain("NOT reviewed");
  });
});
