import type { CommandId } from "./whitelist.js";

export interface SandboxJob {
  /** Lowercase letters, digits and dashes only. Becomes part of the container name. */
  runId: string;
  command: CommandId;
  /** Only meaningful for commands that take a number (selftest-sleep). Validated by the whitelist. */
  seconds?: number;
  /** Host directory holding the PR checkout. Copied INTO the sandbox, never bind-mounted. */
  checkoutDir?: string;
  timeoutSeconds: number;
}

export interface SandboxResult {
  containerName: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Hit the per-job time limit and was killed. */
  timedOut: boolean;
  /** Killed because the kill switch tripped. */
  killed: boolean;
  /** stdout/stderr exceeded the cap and were cut. */
  truncated: boolean;
  durationMs: number;
}

/** What the orchestrator depends on. Real = Docker, tests = FakeRunner. */
export interface SandboxRunner {
  run(job: SandboxJob, signal?: AbortSignal): Promise<SandboxResult>;
}

export interface SandboxLimits {
  image: string;
  memory: string; // e.g. "2g"
  cpus: string; // e.g. "2"
  pids: number;
  outputLimitBytes: number;
}
