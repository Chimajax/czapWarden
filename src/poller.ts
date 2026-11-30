import type { Analyzer } from "./analyzer/index.js";
import type { Config } from "./config.js";
import type { GitHubSource } from "./github/source.js";
import { relevant } from "./github/relevance.js";
import { abortableSleep, isKilled, KilledError, KillSwitch } from "./killswitch.js";
import { newRunId, runReview, type Reviewer, type RunStatus } from "./orchestrator.js";
import { TraceWriter } from "./trace/index.js";

export interface PollerDeps {
  cfg: Config;
  source: GitHubSource;
  makeReviewer(pr: number, headSha: string): Reviewer;
  makeAnalyzer(trace: TraceWriter): Analyzer;
  kill: KillSwitch;
  session: TraceWriter;
  newTrace(label: string): TraceWriter;
  now?: () => number;
}

const MAX_ATTEMPTS = 3;
const MAX_CONSECUTIVE_POLL_FAILURES = 5;

/** In-memory only: no database. Cross-restart dedupe is done via markers on the PR itself. */
export class PollState {
  done = new Set<string>();
  attempts = new Map<string, number>();
  runStarts: number[] = [];
  limitLogged = false;
}

/** Model and LLM host (NEVER the key) recorded in every session_start. */
export function sessionInfo(cfg: Config): Record<string, unknown> {
  let llmHost = "";
  try { llmHost = new URL(cfg.LLM_BASE_URL).host; } catch { llmHost = "invalid-url"; }
  return { mode: cfg.CZAP_MODE, repo: cfg.GITHUB_REPO, model: cfg.CZAP_MODE === "live" ? cfg.LLM_MODEL : "mock", llmHost: cfg.CZAP_MODE === "live" ? llmHost : "none", ...(cfg.MOCK_STEP_DELAY_MS ? { demoStepDelayMs: cfg.MOCK_STEP_DELAY_MS } : {}) };
}

const keyOf = (n: number, sha: string) => `${n}@${sha}`;

/** One pass over open PRs. Returns the statuses of reviews it ran. */
export async function pollOnce(d: PollerDeps, st: PollState): Promise<RunStatus[]> {
  const { cfg, source, kill, session: s } = d;
  const now = d.now ?? Date.now;
  kill.check("poll");
  const { prs, httpStatus } = await source.listOpenPulls();
  s.emit({ type: "poll", repo: cfg.GITHUB_REPO, httpStatus, open: prs.length });
  const results: RunStatus[] = [];

  for (const p of prs) {
    kill.check("poll");
    const key = keyOf(p.number, p.headSha);
    if (st.done.has(key) || (st.attempts.get(key) ?? 0) >= MAX_ATTEMPTS) continue;

    const pr = await source.getPr(p.number);
    const rel = relevant(pr.input.pr.files);
    // headSha may have moved between list and get; trust the freshly fetched one.
    const realKey = keyOf(p.number, pr.headSha);
    if (!rel.review) {
      st.done.add(realKey).add(key);
      s.emit({ type: "skip", pr: p.number, reason: "no-solidity-or-risky-files" });
      continue;
    }
    if (await source.alreadyReviewed(p.number, pr.headSha)) {
      st.done.add(realKey).add(key);
      s.emit({ type: "skip", pr: p.number, sha: pr.headSha, reason: "already-reviewed" });
      continue;
    }

    st.runStarts = st.runStarts.filter((t) => now() - t < 3_600_000);
    if (st.runStarts.length >= cfg.MAX_RUNS_PER_HOUR) {
      if (!st.limitLogged) s.emit({ type: "limit_hit", limit: "MAX_RUNS_PER_HOUR", max: cfg.MAX_RUNS_PER_HOUR });
      st.limitLogged = true;
      break; // wait for the window to slide; nothing is skipped permanently
    }
    st.limitLogged = false;
    st.runStarts.push(now());

    const trace = d.newTrace(`pr${p.number}-${pr.headSha.slice(0, 7)}`);
    s.emit({ type: "step_start", step: "review", pr: p.number, sha: pr.headSha, prCreatedAt: pr.createdAt, trace: trace.path });
    if (pr.unpatched.length) trace.emit({ type: "not_reviewed", reason: "files-without-patch", files: pr.unpatched.slice(0, 20) });
    const status = await runReview({
      cfg,
      input: pr.input,
      analyzer: d.makeAnalyzer(trace),
      reviewer: d.makeReviewer(p.number, pr.headSha),
      kill,
      trace,
    });
    results.push(status);
    s.emit({ type: "step_end", step: "review", pr: p.number, status });

    if (status === "killed") break;
    if (status === "error") {
      const n = (st.attempts.get(realKey) ?? 0) + 1;
      st.attempts.set(realKey, n);
      s.emit({ type: "retry", where: "review", pr: p.number, attempt: n, of: MAX_ATTEMPTS });
      if (n >= MAX_ATTEMPTS) s.emit({ type: "error", where: "review", pr: p.number, sha: pr.headSha, message: `gave up after ${n} failed attempts; see the review trace for the reason` });
    } else st.done.add(realKey).add(key);
  }
  return results;
}

/** Poll forever until killed. Fails closed after repeated intake failures. */
export async function pollLoop(d: PollerDeps): Promise<"killed" | "failed"> {
  const st = new PollState();
  let failures = 0;
  d.session.emit({ type: "session_start", ...sessionInfo(d.cfg), intervalSeconds: d.cfg.POLL_INTERVAL_SECONDS });
  try {
    for (;;) {
      try {
        const res = await pollOnce(d, st);
        failures = 0;
        if (res.includes("killed")) throw new KilledError("review");
      } catch (e) {
        if (isKilled(e) || d.kill.tripped) throw e;
        failures++;
        d.session.emit({ type: "error", where: "poll", message: e instanceof Error ? e.message : String(e), consecutive: failures });
        if (failures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          d.session.emit({ type: "session_end", status: "error", reason: "too-many-poll-failures" });
          return "failed";
        }
      }
      await abortableSleep(d.cfg.POLL_INTERVAL_SECONDS * 1000, d.kill, "poll-wait");
    }
  } catch (e) {
    d.session.emit({ type: "kill", where: isKilled(e) ? e.where : "in-flight" });
    d.session.emit({ type: "session_end", status: "killed" });
    return "killed";
  }
}

export type SessionStatus = "completed" | "killed" | "limit" | "error";

/**
 * One polling pass, then exit. The session status is "completed" ONLY if every
 * review completed. A failed poll (after retries) or failed review is an error
 * event + status "error" + non-zero exit. It is never reported as "0 PRs".
 */
export async function reviewOnce(d: PollerDeps): Promise<{ status: SessionStatus; exitCode: number }> {
  const s = d.session;
  s.emit({ type: "session_start", ...sessionInfo(d.cfg), once: true });
  let status: SessionStatus;
  let reviews = 0;
  try {
    const res = await pollOnce(d, new PollState());
    reviews = res.length;
    status = res.includes("killed") ? "killed" : res.includes("error") ? "error" : res.includes("limit") ? "limit" : "completed";
  } catch (e) {
    if (isKilled(e) || d.kill.tripped) {
      s.emit({ type: "kill", where: isKilled(e) ? e.where : "in-flight" });
      status = "killed";
    } else {
      s.emit({ type: "error", where: "poll", message: e instanceof Error ? e.message : String(e) });
      status = "error";
    }
  }
  s.emit({ type: "session_end", status, reviews });
  return { status, exitCode: status === "completed" ? 0 : 1 };
}
