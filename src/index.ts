import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MockAnalyzer } from "./analyzer/index.js";
import { loadConfig, loadDotEnv, secretValues } from "./config.js";
import { abortableSleep, KillSwitch, trip } from "./killswitch.js";
import { buildLive } from "./live.js";
import { runDoctor } from "./doctor.js";
import { newRunId, Reviewer, runReview } from "./orchestrator.js";
import { pollLoop, reviewOnce } from "./poller.js";
import { TraceWriter } from "./trace/index.js";
import { watch } from "./watch.js";

const HELP = `czap <command>
  mock           replay a fixture PR (no keys, no Docker)
  run            live: poll the configured repo forever, review new PR heads
  review-once    live: one polling pass, then exit
  doctor         check config, network, Docker, kill file (writes nothing, prints no secrets)
  watch          pretty-print the newest trace live (read-only)
  kill           write the kill flag; any running agent stops at once`;

const consoleReviewer: Reviewer = {
  async postComment(body, at) {
    console.log(`\n--- ${at ? `${at.file}:${at.line}` : "SUMMARY"} ---\n${body}`);
  },
};

function armKill(file: string): KillSwitch {
  const kill = new KillSwitch(file);
  kill.watch();
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => kill.trigger());
  return kill;
}

/** Config for commands that must work without live keys (mock, kill, watch). */
const offlineConfig = () => loadConfig({ ...process.env, CZAP_MODE: "mock" });

async function mock(): Promise<number> {
  const cfg = offlineConfig();
  const url = new URL("./mock/fixtures/pr-001.json", import.meta.url);
  const fx = JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
  const trace = new TraceWriter(cfg.TRACE_DIR, newRunId("mock"), secretValues(cfg));
  const kill = armKill(cfg.KILL_FILE);
  const status = await runReview({
    cfg,
    input: { pr: fx.pr, diff: fx.diff, toolOutput: fx.toolOutput },
    analyzer: new MockAnalyzer(fx.recordedLlmResponse, cfg.MOCK_STEP_DELAY_MS ? () => abortableSleep(cfg.MOCK_STEP_DELAY_MS, kill, "analyze") : undefined),
    reviewer: consoleReviewer,
    kill,
    trace,
  });
  kill.stop();
  console.log(`\nrun ${status}; trace: ${trace.path}`);
  return status === "completed" ? 0 : 1;
}

async function live(once: boolean): Promise<number> {
  const cfg = loadConfig({ ...process.env, CZAP_MODE: "live" });
  const kill = armKill(cfg.KILL_FILE);
  const deps = buildLive(cfg, kill);
  console.log(`live: ${cfg.GITHUB_REPO}, model ${cfg.LLM_MODEL}; session trace ${deps.session.path}`);
  if (once) {
    const r = await reviewOnce(deps);
    kill.stop();
    console.log(`session ${r.status}; trace: ${deps.session.path}`);
    return r.exitCode;
  }
  const r = await pollLoop(deps);
  kill.stop();
  return r === "killed" ? 130 : 1; // always non-zero when stopped (AGENT.md §6.6)
}

async function main(): Promise<number> {
  const [cmd = "mock"] = process.argv.slice(2);
  if (!loadDotEnv() && (cmd === "run" || cmd === "review-once"))
    console.error("warning: no .env in this directory; live mode needs LLM_* and GITHUB_* set in the environment");
  switch (cmd) {
    case "mock": return mock();
    case "run": return live(false);
    case "review-once": return live(true);
    case "kill": {
      const cfg = offlineConfig();
      trip(cfg.KILL_FILE);
      console.log(`kill flag written: ${cfg.KILL_FILE}`);
      return 0;
    }
    case "doctor": return runDoctor();
    case "watch": {
      const ctl = new AbortController();
      process.on("SIGINT", () => ctl.abort());
      await watch(offlineConfig().TRACE_DIR, console.log, ctl.signal);
      return 0;
    }
    default:
      console.error(HELP);
      return 2;
  }
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(`fatal: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
