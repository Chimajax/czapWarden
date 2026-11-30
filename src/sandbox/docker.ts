import { execFile, spawn } from "node:child_process";
import type { SandboxJob, SandboxLimits, SandboxResult, SandboxRunner } from "./types.js";
import { buildCommand, SRC_DIR, WORK_DIR, type CommandSpec } from "./whitelist.js";

export const LABEL = "czap-warden=1";
const RUN_ID = /^[a-z0-9][a-z0-9-]{3,48}$/;
const SANDBOX_UID = "10001:10001";

export const containerName = (runId: string): string => {
  if (!RUN_ID.test(runId)) throw new Error(`invalid runId for a container name: ${JSON.stringify(runId)}`);
  return `czap-${runId}`;
};
export const volumeName = (runId: string) => `czap-vol-${containerName(runId).slice(5)}`;

export interface ExecResult {
  code: number | null; // null = timed out or could not start
  stdout: string;
  stderr: string;
}
export interface RunningProcess {
  exited: Promise<number | null>;
  /** Kill the local `docker run` client process (fallback only; the container is killed by name). */
  stop(): void;
}
/** All Docker access goes through this port. No shell is ever involved: argv arrays only. */
export interface DockerPort {
  exec(args: string[], o?: { timeoutMs?: number }): Promise<ExecResult>;
  start(args: string[], onData: (stream: "stdout" | "stderr", chunk: Buffer) => void): RunningProcess;
}

export const realDockerPort: DockerPort = {
  exec(args, o = {}) {
    return new Promise((resolve) => {
      execFile("docker", args, { timeout: o.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err && code === null ? String(err.message) : "") });
      });
    });
  },
  start(args, onData) {
    const p = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    p.stdout.on("data", (c: Buffer) => onData("stdout", c));
    p.stderr.on("data", (c: Buffer) => onData("stderr", c));
    const exited = new Promise<number | null>((resolve) => {
      p.on("error", () => resolve(null));
      p.on("close", (code) => resolve(code));
    });
    return { exited, stop: () => void p.kill() };
  },
};

/**
 * Build the `docker run` argv. Pure and unit-tested: this is where the sandbox
 * guarantees live. There is no host bind mount, no network, no privileges.
 */
export function buildRunArgs(name: string, spec: CommandSpec, lim: SandboxLimits, volume?: string): string[] {
  const args = [
    "run", "--rm", "--init",
    "--name", name,
    "--label", LABEL,
    "--pull", "never", // nothing is downloaded at run time
    "--network", "none",
    "--read-only",
    "--user", SANDBOX_UID,
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(lim.pids),
    "--memory", lim.memory,
    "--memory-swap", lim.memory, // no swap
    "--cpus", lim.cpus,
    "--ulimit", "nofile=1024:1024",
    "--tmpfs", "/tmp:rw,nosuid,size=128m,uid=10001,gid=10001",
    "--tmpfs", `${WORK_DIR}:rw,nosuid,size=512m,uid=10001,gid=10001`,
    "--workdir", WORK_DIR,
  ];
  for (const [k, v] of Object.entries(spec.env)) args.push("-e", `${k}=${v}`);
  if (volume) args.push("-v", `${volume}:${SRC_DIR}:ro`); // named volume, read-only. Never a host path.
  args.push(lim.image, ...spec.argv);
  return args;
}

class Capped {
  private parts: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private limit: number) {}
  add(c: Buffer) {
    if (this.size >= this.limit) return void (this.truncated = true);
    const room = this.limit - this.size;
    this.parts.push(room >= c.length ? c : c.subarray(0, room));
    this.size += Math.min(room, c.length);
    if (c.length > room) this.truncated = true;
  }
  toString() {
    return Buffer.concat(this.parts).toString("utf8");
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DockerRunner implements SandboxRunner {
  constructor(private lim: SandboxLimits, private port: DockerPort = realDockerPort) {}

  /** Copy the checkout into a fresh named volume (works on Linux, Windows, Codespaces; no host mounts). */
  private async loadSource(runId: string, checkoutDir: string): Promise<void> {
    const vol = volumeName(runId);
    const helper = `${containerName(runId)}-load`;
    const must = async (args: string[]) => {
      const r = await this.port.exec(args, { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`docker ${args[0]} failed: ${r.stderr.trim().split("\n")[0] ?? "unknown error"}`);
    };
    await must(["volume", "create", "--label", LABEL, vol]);
    await must(["create", "--name", helper, "--label", LABEL, "--network", "none", "-v", `${vol}:${SRC_DIR}`, this.lim.image, "true"]);
    try {
      await must(["cp", `${checkoutDir}/.`, `${helper}:${SRC_DIR}`]);
    } finally {
      await this.port.exec(["rm", "-f", helper]);
    }
  }

  async run(job: SandboxJob, signal?: AbortSignal): Promise<SandboxResult> {
    const name = containerName(job.runId);
    const spec = buildCommand(job.command, { seconds: job.seconds });
    const t0 = Date.now();
    const result = (p: Partial<SandboxResult>): SandboxResult => ({
      containerName: name, exitCode: null, stdout: "", stderr: "", timedOut: false, killed: false, truncated: false, durationMs: Date.now() - t0, ...p,
    });
    if (signal?.aborted) return result({ killed: true });

    let vol: string | undefined;
    try {
      if (spec.needsSource) {
        if (!job.checkoutDir) throw new Error(`${job.command} needs a checkoutDir`);
        vol = volumeName(job.runId); // name first: cleanup must remove it even if loading fails halfway
        await this.loadSource(job.runId, job.checkoutDir);
      }
      if (signal?.aborted) return result({ killed: true });

      const out = new Capped(this.lim.outputLimitBytes);
      const err = new Capped(this.lim.outputLimitBytes);
      const proc = this.port.start(buildRunArgs(name, spec, this.lim, vol), (s, c) => (s === "stdout" ? out : err).add(c));
      let exited = false;
      let timedOut = false;
      let killed = false;
      void proc.exited.then(() => (exited = true));

      /** `docker kill <name>`, retried until the container exists/dies or the run client exits. */
      const killByName = async () => {
        for (let i = 0; i < 40 && !exited; i++) {
          const r = await this.port.exec(["kill", name], { timeoutMs: 5000 });
          if (r.code === 0) break;
          await sleep(150);
        }
        // Fallback: if the client is somehow still attached a few seconds later, drop it.
        setTimeout(() => { if (!exited) proc.stop(); }, 5000).unref();
      };
      const timer = setTimeout(() => { timedOut = true; void killByName(); }, job.timeoutSeconds * 1000);
      const onAbort = () => { killed = true; void killByName(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();

      const exitCode = await proc.exited;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      return result({ exitCode, stdout: out.toString(), stderr: err.toString(), timedOut, killed, truncated: out.truncated || err.truncated });
    } finally {
      // Idempotent cleanup. Never leave a container or volume behind.
      await this.port.exec(["rm", "-f", name]);
      await this.port.exec(["rm", "-f", `${name}-load`]);
      if (vol) await this.port.exec(["volume", "rm", "-f", vol]);
    }
  }
}

/**
 * Used by `czap kill`: find every czapWarden container BY LABEL, then `docker kill`
 * each BY NAME. Works even if the agent process is wedged or already dead.
 */
export async function killAllSandboxes(port: DockerPort = realDockerPort): Promise<{ killed: string[]; errors: string[] }> {
  const killed: string[] = [];
  const errors: string[] = [];
  const ls = await port.exec(["ps", "--filter", `label=${LABEL}`, "--format", "{{.Names}}"], { timeoutMs: 8000 });
  if (ls.code !== 0) return { killed, errors: [`docker ps failed: ${ls.stderr.trim().split("\n")[0] || "docker not reachable"}`] };
  const names = ls.stdout.split("\n").map((s) => s.trim()).filter((n) => /^czap-[a-z0-9-]+$/.test(n)); // never pass odd names through
  await Promise.all(
    names.map(async (n) => {
      const r = await port.exec(["kill", n], { timeoutMs: 8000 });
      if (r.code === 0) killed.push(n);
      else errors.push(`kill ${n}: ${r.stderr.trim().split("\n")[0]}`);
    }),
  );
  // best-effort: drop leftover source volumes
  const vols = await port.exec(["volume", "ls", "-q", "--filter", `label=${LABEL}`], { timeoutMs: 8000 });
  if (vols.code === 0)
    for (const v of vols.stdout.split("\n").map((s) => s.trim()).filter((v) => /^czap-vol-[a-z0-9-]+$/.test(v))) await port.exec(["volume", "rm", "-f", v], { timeoutMs: 8000 });
  return { killed, errors };
}
