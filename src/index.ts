import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MockAnalyzer } from "./analyzer/index.js";
import { loadConfig, secretValues } from "./config.js";
import { abortableSleep, KillSwitch, trip } from "./killswitch.js";
import { newRunId, Reviewer, runReview } from "./orchestrator.js";
import { TraceWriter } from "./trace/index.js";

const consoleReviewer: Reviewer = {
  async postComment(body, at) {
    console.log(`\n--- ${at ? `${at.file}:${at.line}` : "SUMMARY"} ---\n${body}`);
  },
};

async function main(): Promise<number> {
  const [cmd = "mock"] = process.argv.slice(2);
  const cfg = loadConfig();
  if (cmd === "kill") {
    trip(cfg.KILL_FILE);
    console.log(`kill flag written: ${cfg.KILL_FILE}`);
    return 0;
  }
  if (cmd !== "mock") {
    console.error(`'${cmd}' is not implemented yet (live mode is next).`);
    return 2;
  }
  const url = new URL("./mock/fixtures/pr-001.json", import.meta.url);
  const fx = JSON.parse(readFileSync(fileURLToPath(url), "utf8"));
  const trace = new TraceWriter(cfg.TRACE_DIR, newRunId(), secretValues(cfg));
  const kill = new KillSwitch(cfg.KILL_FILE);
  kill.watch();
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

main().then((c) => process.exit(c));
