import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../policy/index.js";

export type TraceEvent = {
  type:
    | "run_start" | "step_start" | "step_end" | "pr_seen" | "tool_run" | "llm_call"
    | "decision" | "post" | "post_blocked" | "post_warn" | "post_failed" | "sanitized"
    | "limit_hit" | "kill" | "error" | "run_end"
    | "session_start" | "session_end" | "poll" | "skip" | "retry" | "not_reviewed";
  [k: string]: unknown;
};

/** Append-only JSONL. Every line is redacted before it touches disk. */
export class TraceWriter {
  readonly path: string;
  constructor(dir: string, readonly runId: string, private secrets: string[] = []) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${runId}.jsonl`);
  }
  emit(ev: TraceEvent): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), run: this.runId, ...ev });
    appendFileSync(this.path, redact(line, this.secrets) + "\n");
  }
}
