import { abortableDelay } from "./util.js";
import type { SandboxJob, SandboxResult, SandboxRunner } from "./types.js";

export interface FakeScript {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** Simulated run time. Respects the abort signal and the job timeout like the real runner. */
  durationMs?: number;
}

/** In-memory runner for tests. Never touches Docker. Records every job it was given. */
export class FakeRunner implements SandboxRunner {
  jobs: SandboxJob[] = [];
  constructor(private script: FakeScript | ((j: SandboxJob) => FakeScript) = {}) {}

  async run(job: SandboxJob, signal?: AbortSignal): Promise<SandboxResult> {
    this.jobs.push(job);
    const s = typeof this.script === "function" ? this.script(job) : this.script;
    const t0 = Date.now();
    const base = { containerName: `czap-${job.runId}`, stdout: "", stderr: "", truncated: false };
    const want = s.durationMs ?? 0;
    const limit = job.timeoutSeconds * 1000;
    const outcome = await abortableDelay(Math.min(want, limit), signal);
    if (outcome === "aborted") return { ...base, exitCode: 137, timedOut: false, killed: true, durationMs: Date.now() - t0 };
    if (want > limit) return { ...base, exitCode: 137, timedOut: true, killed: false, durationMs: Date.now() - t0 };
    return { ...base, stdout: s.stdout ?? "", stderr: s.stderr ?? "", exitCode: s.exitCode ?? 0, timedOut: false, killed: false, durationMs: Date.now() - t0 };
  }
}
