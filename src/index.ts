import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MockAnalyzer } from "./analyzer/index.js";
import { loadConfig, loadDotEnv, secretValues } from "./config.js";
import { abortableSleep, KillSwitch, trip } from "./killswitch.js";
import { buildLive } from "./live.js";
import { runDoctor } from "./doctor.js";
import { newRunId, Reviewer, runReview } from "./orchestrator.js";
import { pollLoop, reviewOnce } from "./poller.js";
import { TraceWriter } from "./trace/index.js";
import { DockerRunner, killAllSandboxes } from "./sandbox/docker.js";
import { watch } from "./watch.js";

const HELP = `czap <command>
  mock           replay a fixture PR (no keys, no Docker)
  run            live: poll the configured repo forever, review new PR heads
  review-once    live: one polling pass, then exit
  doctor         check config, network, Docker, kill file (writes nothing, prints no secrets)
  sandbox-selftest [seconds]  run a plain sleep container in the locked-down sandbox (kill-hook proof)
  watch          pretty-print the newest trace live (read-only)
  resume         remove the kill flag so runs can start again
  kill           write the kill flag; any running agent stops at once`;

const consoleReviewer: Reviewer = {
  async postReview(r) {
    for (const c of r.comments) console.log(`\n--- ${c.at.file}:${c.at.line} ---\n${c.body}`);
    console.log(`\n--- SUMMARY ---\n${r.summary}`);
    return { mode: "review", inline: r.comments.length, dropped: 0 };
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

/** Kill-hook proof: a plain `sleep` in the real sandbox flags. `czap kill` must stop it within seconds. */
async function selftest(seconds: number): Promise<number> {
  const cfg = offlineConfig();
  const trace = new TraceWriter(cfg.TRACE_DIR, newRunId("selftest"), secretValues(cfg));
  const kill = armKill(cfg.KILL_FILE);
  const runner = new DockerRunner({
    image: cfg.SANDBOX_SELFTEST_IMAGE, memory: cfg.SANDBOX_MEMORY, cpus: cfg.SANDBOX_CPUS, pids: cfg.SANDBOX_PIDS, outputLimitBytes: cfg.SANDBOX_OUTPUT_LIMIT_BYTES,
  });
  const runId = `selftest-${Date.now().toString(36)}`;
  trace.emit({ type: "run_start", mode: "selftest", image: cfg.SANDBOX_SELFTEST_IMAGE });
  trace.emit({ type: "tool_run", tool: "selftest-sleep", container: `czap-${runId}`, seconds });
  console.log(`container czap-${runId}: sleeping ${seconds}s (run \`czap kill\` in another terminal)`);
  const t0 = Date.now();
  try {
    const r = await runner.run({ runId, command: "selftest-sleep", seconds, timeoutSeconds: cfg.SANDBOX_TIMEOUT_SECONDS }, kill.signal);
    trace.emit({ type: "tool_run", tool: "selftest-sleep", container: r.containerName, exitCode: r.exitCode, killed: r.killed, timedOut: r.timedOut, ms: r.durationMs });
    if (r.killed) trace.emit({ type: "kill", where: "sandbox" });
    trace.emit({ type: "run_end", status: r.killed ? "killed" : r.timedOut ? "limit" : r.exitCode === 0 ? "completed" : "error" });
    console.log(`sandbox ${r.killed ? "KILLED" : r.timedOut ? "TIMED OUT" : `exit ${r.exitCode}`} after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return r.exitCode === 0 && !r.killed && !r.timedOut ? 0 : 1;
  } catch (e) {
    trace.emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
    trace.emit({ type: "run_end", status: "error" });
    console.error(`selftest failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    kill.stop();
  }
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
      // Also stop any sandbox container directly: docker kill BY NAME. Works even if the agent is wedged.
      const k = await killAllSandboxes();
      for (const n of k.killed) console.log(`docker kill ${n}: done`);
      for (const e of k.errors) console.log(`note: ${e}`);
      if (!k.killed.length && !k.errors.length) console.log("no sandbox containers running");
      return 0;
    }
    case "resume": {
      const cfg = offlineConfig();
      if (existsSync(cfg.KILL_FILE)) {
        rmSync(cfg.KILL_FILE, { force: true });
        console.log(`kill flag removed: ${cfg.KILL_FILE}. Runs can start again.`);
      } else console.log(`no kill flag at ${cfg.KILL_FILE}; nothing to do`);
      return 0;
    }
    case "doctor": return runDoctor();
    case "sandbox-selftest": return selftest(Number(process.argv[3] ?? 120));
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
