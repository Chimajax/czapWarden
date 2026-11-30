import type { Analyzer, AnalyzerInput } from "./analyzer/index.js";
import { LlmAnalyzer, makeClient } from "./analyzer/llm.js";
import { Config, secretValues } from "./config.js";
import { OctokitApi } from "./github/api.js";
import { GitHubReviewer } from "./github/reviewer.js";
import { GitHubSource } from "./github/source.js";
import { abortableSleep, type KillSwitch } from "./killswitch.js";
import { newRunId } from "./orchestrator.js";
import type { PollerDeps } from "./poller.js";
import { TraceWriter } from "./trace/index.js";

/** Demo only: delays the analyze step (abortable) so the kill switch can be shown mid-step. Recorded in session_start. */
class DelayedAnalyzer implements Analyzer {
  constructor(private inner: Analyzer, private ms: number, private kill: KillSwitch) {}
  async analyze(input: AnalyzerInput) {
    await abortableSleep(this.ms, this.kill, "analyze");
    return this.inner.analyze(input);
  }
}

/** Wires live mode: real GitHub (comment-only), real LLM (no tools). */
export function buildLive(cfg: Config, kill: KillSwitch): PollerDeps {
  const secrets = secretValues(cfg);
  const session = new TraceWriter(cfg.TRACE_DIR, newRunId("session"), secrets);
  const api = new OctokitApi(cfg.GITHUB_TOKEN, cfg.GITHUB_REPO, {
    timeoutMs: cfg.GITHUB_TIMEOUT_MS,
    signal: kill.signal,
    onRetry: (r) => session.emit({ type: "retry", where: "github", ...r }),
  });
  const wrap = (a: Analyzer): Analyzer => (cfg.MOCK_STEP_DELAY_MS ? new DelayedAnalyzer(a, cfg.MOCK_STEP_DELAY_MS, kill) : a);
  const client = makeClient(cfg.LLM_BASE_URL, cfg.LLM_API_KEY, cfg.LLM_TIMEOUT_MS);
  return {
    cfg,
    kill,
    session,
    source: new GitHubSource(api),
    makeReviewer: (pr, sha) => new GitHubReviewer(api, pr, sha),
    makeAnalyzer: (trace) => wrap(new LlmAnalyzer({ client, model: cfg.LLM_MODEL, maxTokensPerRun: cfg.MAX_TOKENS_PER_RUN, reasoningEffort: cfg.LLM_REASONING_EFFORT || undefined, signal: kill.signal, trace })),
    newTrace: (label) => new TraceWriter(cfg.TRACE_DIR, newRunId(label), secrets),
  };
}
