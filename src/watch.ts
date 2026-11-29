import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const C = { dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m", bold: "\x1b[1m", off: "\x1b[0m" };

const COLOR: Record<string, string> = {
  run_start: C.cyan, session_start: C.cyan, run_end: C.bold, session_end: C.bold,
  post: C.green, kill: C.red, error: C.red, limit_hit: C.red, post_blocked: C.red, post_failed: C.yellow,
  post_warn: C.yellow, not_reviewed: C.yellow, retry: C.yellow, skip: C.dim, poll: C.dim, sanitized: C.dim,
};

export function formatEvent(ev: Record<string, unknown>): string {
  const { ts, run: _run, type, ...rest } = ev;
  const time = typeof ts === "string" ? ts.slice(11, 19) : "--:--:--";
  const body = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ");
  return `${C.dim}${time}${C.off} ${COLOR[String(type)] ?? ""}${String(type).padEnd(13)}${C.off} ${body}`;
}

function newest(dir: string): string | null {
  let best: { f: string; m: number } | null = null;
  try {
    for (const n of readdirSync(dir)) {
      if (!n.endsWith(".jsonl")) continue;
      const m = statSync(join(dir, n)).mtimeMs;
      if (!best || m > best.m) best = { f: join(dir, n), m };
    }
  } catch { /* dir not there yet */ }
  return best?.f ?? null;
}

/** Live trace pretty-printer. Follows the newest trace file; read-only. Ctrl-C to quit. */
export async function watch(dir: string, out: (s: string) => void = console.log, stop?: AbortSignal): Promise<void> {
  let file: string | null = null;
  let pos = 0;
  let buf = "";
  out(`${C.dim}watching ${dir} (Ctrl-C to quit)${C.off}`);
  while (!stop?.aborted) {
    const latest = newest(dir);
    if (latest && latest !== file) {
      file = latest;
      pos = 0;
      buf = "";
      out(`${C.dim}-- ${file}${C.off}`);
    }
    if (file) {
      const size = statSync(file).size;
      if (size > pos) {
        const fd = openSync(file, "r");
        const chunk = Buffer.alloc(size - pos);
        readSync(fd, chunk, 0, chunk.length, pos);
        closeSync(fd);
        pos = size;
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) {
          try { out(formatEvent(JSON.parse(l))); } catch { out(l); }
        }
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}
