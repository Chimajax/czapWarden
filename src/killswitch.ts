import { existsSync, writeFileSync } from "node:fs";

export class KilledError extends Error {
  readonly killed = true as const;
  constructor(readonly where: string) {
    super(`kill switch triggered at ${where}`);
    this.name = "KilledError";
  }
}

/**
 * Brand check, not instanceof. Under vitest, vite-node intermittently loads this
 * module twice in one worker (the thrown error's constructor is named KilledError
 * but !== the imported class). Plain `tsx`/node loads it once; see tests/e2e.
 */
export const isKilled = (e: unknown): e is KilledError =>
  e instanceof KilledError || (typeof e === "object" && e !== null && (e as { killed?: unknown }).killed === true);

/** Resolves after ms, or rejects with KilledError as soon as the switch trips. */
export function abortableSleep(ms: number, kill: KillSwitch, where: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(t); kill.signal.removeEventListener("abort", onAbort); };
    const onAbort = () => { done(); reject(new KilledError(where)); };
    const t = setTimeout(() => { done(); resolve(); }, ms);
    if (kill.signal.aborted) onAbort(); else kill.signal.addEventListener("abort", onAbort);
  });
}

/**
 * File flag + in-process abort. `signal` lets long operations (the sandbox
 * command) be interrupted mid-step, not just at boundaries. `watch()` polls
 * the file so a running step sees an external `czap kill` quickly.
 */
export class KillSwitch {
  private ctl = new AbortController();
  private timer?: NodeJS.Timeout;
  constructor(private file: string) {}

  get signal(): AbortSignal {
    return this.ctl.signal;
  }
  get tripped(): boolean {
    return this.ctl.signal.aborted || existsSync(this.file);
  }
  /** Call at every step boundary. */
  check(where: string): void {
    if (this.tripped) {
      this.ctl.abort();
      throw new KilledError(where);
    }
  }
  /** In-process trigger (Ctrl-C / SIGTERM). Same effect as the file flag. */
  trigger(): void {
    this.ctl.abort();
  }
  watch(intervalMs = 250): void {
    this.timer = setInterval(() => {
      if (existsSync(this.file)) this.ctl.abort();
    }, intervalMs);
    this.timer.unref();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

export function trip(file: string): void {
  writeFileSync(file, `killed ${new Date().toISOString()}\n`);
}
