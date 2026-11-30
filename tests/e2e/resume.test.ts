import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const czap = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [tsx, "src/index.ts", ...args], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000 });

it("czap resume removes the kill flag; czap kill creates it; resume is a no-op when absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "czap-resume-"));
  const env = { KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir };
  expect(czap(["resume"], env).stdout).toContain("nothing to do");
  writeFileSync(env.KILL_FILE, "x");
  const r = czap(["resume"], env);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("kill flag removed");
  expect(existsSync(env.KILL_FILE)).toBe(false);
  expect(czap(["kill"], env).status).toBe(0);
  expect(existsSync(env.KILL_FILE)).toBe(true);
}, 90_000);
