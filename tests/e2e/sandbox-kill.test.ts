import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const IMAGE = "busybox:stable";

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 60_000, stdio: "ignore" });
    try {
      execFileSync("docker", ["image", "inspect", IMAGE], { timeout: 30_000, stdio: "ignore" });
    } catch {
      execFileSync("docker", ["pull", IMAGE], { timeout: 180_000, stdio: "ignore" });
    }
    return true;
  } catch {
    return false;
  }
}
const ready = dockerReady();

const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
const cli = (args: string[], env: Record<string, string>) =>
  spawn(process.execPath, [tsx, "src/index.ts", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
const exited = (p: ReturnType<typeof cli>) => new Promise<number | null>((r) => p.on("exit", (c) => r(c)));
const list = (all: boolean) =>
  execFileSync("docker", ["ps", ...(all ? ["-a"] : []), "--filter", "label=czap-warden=1", "--format", "{{.Names}}"], { encoding: "utf8" }).split("\n").filter(Boolean);
const names = () => list(true);

// Real Docker, real CLI. Skipped (not faked) when the daemon is unreachable.
describe.skipIf(!ready)("sandbox kill hook (real Docker, plain sleep container)", () => {
  it("`czap kill` docker-kills the container by name within seconds; run ends killed; nothing left behind", async () => {
    const dir = mkdtempSync(join(tmpdir(), "czap-sbx-"));
    const env = { KILL_FILE: join(dir, ".KILL"), TRACE_DIR: dir };
    const agent = cli(["sandbox-selftest", "300"], env);
    const agentExit = exited(agent); // attach at spawn: a late listener can miss an early exit
    let err = "";
    agent.stderr!.on("data", (d) => (err += d));

    let name = "";
    for (let i = 0; i < 120 && !name; i++) {
      name = names()[0] ?? "";
      if (!name) await new Promise((r) => setTimeout(r, 500));
    }
    expect(name, `container never appeared. stderr: ${err}`).toMatch(/^czap-selftest-/);

    // the guarantees hold on the live container, not just in the flag builder
    const info = JSON.parse(execFileSync("docker", ["inspect", name], { encoding: "utf8" }))[0];
    expect(info.HostConfig.NetworkMode).toBe("none");
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.Config.User).toBe("10001:10001");
    expect(info.HostConfig.CapDrop).toEqual(["ALL"]);
    expect(info.HostConfig.Privileged).toBe(false);
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(info.HostConfig.Memory).toBeGreaterThan(0);

    const t0 = Date.now();
    const killer = cli(["kill"], env);
    expect(await exited(killer)).toBe(0);
    const killMs = Date.now() - t0;
    expect(killMs, "czap kill must finish within seconds").toBeLessThan(20_000);
    expect(list(false), "container must not be running after czap kill").not.toContain(name);

    const code = await agentExit;
    expect(code).not.toBe(0);
    expect(names(), "nothing left behind once the run has ended").not.toContain(name);
    const trace = readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(".jsonl"))!), "utf8");
    expect(trace).toContain('"killed":true');
    expect(trace).toContain('"status":"killed"');
  }, 240_000);
});
