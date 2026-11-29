import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const run = (args: string[], env: Record<string, string>) =>
  spawn(process.execPath, [tsx, "src/index.ts", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
const exited = (p: ReturnType<typeof run>) => new Promise<number | null>((r) => p.on("exit", (c) => r(c)));
/** Fail with the name of the phase that stalled instead of a bare test timeout. */
const within = <T>(p: Promise<T>, ms: number, phase: string, info: () => string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`stalled in phase "${phase}" (> ${ms}ms). ${info()}`)), ms))]);

// Real process, real CLI, real kill flag: proves the kill path outside vitest's module loader.
it("czap kill stops a real run mid-step: non-zero exit, nothing posted, trace says killed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "czap-e2e-"));
  const env = { KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir, MOCK_STEP_DELAY_MS: "60000" };
  const agent = run(["mock"], env);
  // Attach the exit listener NOW. If it is attached later and the agent has already exited
  // (it exits as soon as the kill flag is written), the event is missed and the test hangs.
  const agentExit = exited(agent);
  let out = "";
  let err = "";
  agent.stdout!.on("data", (d) => (out += d));
  agent.stderr!.on("data", (d) => (err += d));
  const t0 = Date.now();
  // wait until the run is inside the analyze step
  for (let i = 0; i < 300; i++) {
    const f = readdirSync(dir).find((n) => n.endsWith(".jsonl"));
    if (f && readFileSync(join(dir, f), "utf8").includes("step_start")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const phases: string[] = [`step_start seen after ${Date.now() - t0}ms`];
  const info = () => `${phases.join("; ")}; agent stderr: ${err.slice(0, 500)}; agent stdout: ${out.slice(0, 300)}`;
  const killer = run(["kill"], env);
  await within(exited(killer), 40000, "czap kill command", info);
  phases.push(`czap kill returned at ${Date.now() - t0}ms`);
  expect(existsSync(env.KILL_FILE)).toBe(true);
  const code = await within(agentExit, 40000, "agent exit after kill", info);
  expect(Date.now() - t0, `agent stderr: ${err}`).toBeLessThan(45000); // far below the 30s step: interrupted, not finished
  expect(code).not.toBe(0);
  const trace = readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(".jsonl"))!), "utf8");
  expect(trace).toContain('"type":"kill"');
  expect(trace).toContain('"status":"killed"');
  expect(trace).not.toContain('"type":"post"');
  expect(out).not.toContain("SUMMARY");
}, 90000);
