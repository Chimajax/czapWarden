import { describe, expect, it } from "vitest";
import { buildRunArgs, containerName, DockerRunner, killAllSandboxes, volumeName, type DockerPort, type ExecResult } from "../../src/sandbox/docker.js";
import { FakeRunner } from "../../src/sandbox/fake.js";
import type { SandboxLimits } from "../../src/sandbox/types.js";
import { buildCommand } from "../../src/sandbox/whitelist.js";

const lim: SandboxLimits = { image: "img:1", memory: "2g", cpus: "2", pids: 256, outputLimitBytes: 1000 };

/** Scriptable Docker port: records every call; `docker kill <name>` ends the "running" container. */
function fakePort(opts: { runMs?: number; outputs?: string[]; failOn?: (args: string[]) => ExecResult | undefined } = {}) {
  const calls: string[][] = [];
  let finish: (code: number) => void = () => {};
  let alive = false;
  const port: DockerPort = {
    async exec(args) {
      calls.push(args);
      const forced = opts.failOn?.(args);
      if (forced) return forced;
      if (args[0] === "kill") {
        if (!alive) return { code: 1, stdout: "", stderr: "No such container" };
        alive = false;
        finish(137);
        return { code: 0, stdout: args[1] ?? "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    start(args, onData) {
      calls.push(args);
      alive = true;
      for (const o of opts.outputs ?? []) onData("stdout", Buffer.from(o));
      const exited = new Promise<number | null>((resolve) => {
        finish = (c) => resolve(c);
        if (opts.runMs !== undefined) setTimeout(() => { alive = false; resolve(0); }, opts.runMs);
      });
      return { exited, stop: () => finish(137) };
    },
  };
  return { port, calls, kills: () => calls.filter((c) => c[0] === "kill") };
}

describe("whitelist", () => {
  it("builds only fixed argv; only a validated integer is variable", () => {
    expect(buildCommand("selftest-sleep", { seconds: 5 }).argv).toEqual(["sleep", "5"]);
    for (const bad of [0, -1, 3601, 1.5, NaN]) expect(() => buildCommand("selftest-sleep", { seconds: bad })).toThrow();
    expect(() => buildCommand("rm -rf /" as never)).toThrow(/not whitelisted/);
    expect(() => buildCommand("bash" as never)).toThrow();
  });
  it("forge forces ffi off and offline via env (which beats foundry.toml)", () => {
    const f = buildCommand("forge-test");
    expect(f.env.FOUNDRY_FFI).toBe("false");
    expect(f.env.FOUNDRY_OFFLINE).toBe("true");
    expect(f.env.FOUNDRY_FS_PERMISSIONS).toBe("[]");
    expect(f.argv.slice(0, 2)).toEqual(["forge", "test"]);
    expect(f.needsSource).toBe(true);
  });
});

describe("container naming", () => {
  it("accepts safe ids, rejects anything that could smuggle arguments", () => {
    expect(containerName("pr7-abc1234")).toBe("czap-pr7-abc1234");
    expect(volumeName("pr7-abc1234")).toBe("czap-vol-pr7-abc1234");
    for (const bad of ["", "ab", "UPPER-case1", "a b c d e", "x;rm -rf /", "../../etc", "--privileged", "a".repeat(80), "ok\nid"])
      expect(() => containerName(bad), bad).toThrow();
  });
});

describe("docker run flags (the sandbox guarantees)", () => {
  const args = buildRunArgs("czap-x-1234", buildCommand("forge-test"), lim, "czap-vol-x-1234");
  const pair = (k: string, v: string) => args.some((a, i) => a === k && args[i + 1] === v);
  it("no network, read-only root, non-root, no caps, no new privileges", () => {
    expect(pair("--network", "none")).toBe(true);
    expect(args).toContain("--read-only");
    expect(pair("--user", "10001:10001")).toBe(true);
    expect(pair("--cap-drop", "ALL")).toBe(true);
    expect(pair("--security-opt", "no-new-privileges")).toBe(true);
  });
  it("cpu / memory (no swap) / pids / file limits", () => {
    expect(pair("--memory", "2g")).toBe(true);
    expect(pair("--memory-swap", "2g")).toBe(true);
    expect(pair("--cpus", "2")).toBe(true);
    expect(pair("--pids-limit", "256")).toBe(true);
    expect(args.some((a) => a.startsWith("nofile="))).toBe(true);
  });
  it("never downloads at run time, never privileged, never shares host namespaces", () => {
    expect(pair("--pull", "never")).toBe(true);
    for (const forbidden of ["--privileged", "--network=host", "--pid=host", "--ipc=host", "--cap-add", "--device", "--volumes-from", "--security-opt=seccomp=unconfined"])
      expect(args).not.toContain(forbidden);
    expect(pair("--network", "host")).toBe(false);
  });
  it("source is a named volume mounted read-only: no host path is ever bind-mounted", () => {
    const mounts = args.filter((a, i) => args[i - 1] === "-v");
    expect(mounts).toEqual(["czap-vol-x-1234:/src:ro"]);
    expect(args.some((a) => /^[A-Za-z]:[\\/]/.test(a) || a.startsWith("/c/") || a.includes("Users"))).toBe(false);
  });
  it("env is forwarded as -e and forces ffi off", () => {
    expect(pair("-e", "FOUNDRY_FFI=false")).toBe(true);
  });
  it("image and argv come last, in order", () => {
    expect(args.slice(-6)).toEqual(["img:1", "forge", "test", "--root", "/src", "--offline"]);
  });
});

describe("DockerRunner", () => {
  const job = { runId: "r-abcd1", command: "selftest-sleep" as const, seconds: 30, timeoutSeconds: 60 };
  it("kill signal => `docker kill <name>` by name, result.killed, cleanup runs", async () => {
    const f = fakePort();
    const ctl = new AbortController();
    const p = new DockerRunner(lim, f.port).run(job, ctl.signal);
    await new Promise((r) => setTimeout(r, 30));
    ctl.abort();
    const r = await p;
    expect(r.killed).toBe(true);
    expect(r.exitCode).toBe(137);
    expect(f.kills()).toContainEqual(["kill", "czap-r-abcd1"]);
    expect(f.calls).toContainEqual(["rm", "-f", "czap-r-abcd1"]);
  });
  it("time limit => kill by name, result.timedOut", async () => {
    const f = fakePort();
    const r = await new DockerRunner(lim, f.port).run({ ...job, timeoutSeconds: 0.05 }, undefined);
    expect(r.timedOut).toBe(true);
    expect(r.killed).toBe(false);
    expect(f.kills().length).toBeGreaterThan(0);
  });
  it("aborted before start: container is never started", async () => {
    const f = fakePort();
    const ctl = new AbortController();
    ctl.abort();
    const r = await new DockerRunner(lim, f.port).run(job, ctl.signal);
    expect(r.killed).toBe(true);
    expect(f.calls.some((c) => c[0] === "run")).toBe(false);
  });
  it("kill retries until the container exists (race with startup)", async () => {
    let n = 0;
    const f = fakePort({
      failOn: (a) => (a[0] === "kill" && ++n < 3 ? { code: 1, stdout: "", stderr: "No such container" } : undefined),
    });
    const ctl = new AbortController();
    const p = new DockerRunner(lim, f.port).run(job, ctl.signal);
    ctl.abort();
    const r = await p;
    expect(r.killed).toBe(true);
    expect(f.kills().length).toBeGreaterThanOrEqual(3);
  });
  it("normal exit returns output, no kill", async () => {
    const f = fakePort({ runMs: 5, outputs: ["hello"] });
    const r = await new DockerRunner(lim, f.port).run(job);
    expect(r).toMatchObject({ exitCode: 0, stdout: "hello", killed: false, timedOut: false });
    expect(f.kills()).toHaveLength(0);
  });
  it("caps output", async () => {
    const f = fakePort({ runMs: 5, outputs: ["x".repeat(900), "y".repeat(900)] });
    const r = await new DockerRunner(lim, f.port).run(job);
    expect(r.stdout.length).toBe(1000);
    expect(r.truncated).toBe(true);
  });
  it("source jobs: volume -> create helper -> docker cp (no mount) -> remove helper; cleanup removes volume", async () => {
    const f = fakePort({ runMs: 5 });
    await new DockerRunner(lim, f.port).run({ runId: "r-abcd1", command: "forge-test", checkoutDir: "C:/tmp/checkout", timeoutSeconds: 60 });
    const verbs = f.calls.map((c) => c.slice(0, 2).join(" "));
    expect(verbs.indexOf("volume create")).toBeLessThan(verbs.findIndex((v) => v.startsWith("create")));
    expect(f.calls).toContainEqual(["cp", "C:/tmp/checkout/.", "czap-r-abcd1-load:/src"]);
    const runCall = f.calls.find((c) => c[0] === "run")!;
    expect(runCall).toContain("czap-vol-r-abcd1:/src:ro");
    expect(runCall.join(" ")).not.toContain("C:/tmp/checkout");
    expect(f.calls).toContainEqual(["volume", "rm", "-f", "czap-vol-r-abcd1"]);
  });
  it("cleans up even when loading the source fails, and surfaces the error", async () => {
    const f = fakePort({ failOn: (a) => (a[0] === "cp" ? { code: 1, stdout: "", stderr: "boom" } : undefined) });
    await expect(
      new DockerRunner(lim, f.port).run({ runId: "r-abcd1", command: "slither", checkoutDir: "/x", timeoutSeconds: 60 }),
    ).rejects.toThrow(/docker cp failed: boom/);
    expect(f.calls).toContainEqual(["volume", "rm", "-f", "czap-vol-r-abcd1"]);
    expect(f.calls.some((c) => c[0] === "run")).toBe(false);
  });
});

describe("killAllSandboxes (czap kill)", () => {
  it("finds containers by label and kills each BY NAME; ignores odd names", async () => {
    const calls: string[][] = [];
    const port: DockerPort = {
      async exec(args) {
        calls.push(args);
        if (args[0] === "ps") return { code: 0, stdout: "czap-a-1234\nevil; rm -rf /\nczap-b-5678\n\n", stderr: "" };
        if (args[0] === "volume" && args[1] === "ls") return { code: 0, stdout: "czap-vol-a-1234\n$(reboot)\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      start: () => { throw new Error("unused"); },
    };
    const r = await killAllSandboxes(port);
    expect(r.killed.sort()).toEqual(["czap-a-1234", "czap-b-5678"]);
    expect(calls).toContainEqual(["kill", "czap-a-1234"]);
    expect(calls.some((c) => c.join(" ").includes("evil") || c.join(" ").includes("reboot"))).toBe(false);
    expect(calls).toContainEqual(["volume", "rm", "-f", "czap-vol-a-1234"]);
    expect(calls[0]).toEqual(["ps", "--filter", "label=czap-warden=1", "--format", "{{.Names}}"]);
  });
  it("reports (does not throw) when docker is unreachable", async () => {
    const port: DockerPort = { async exec() { return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }; }, start: () => { throw new Error("x"); } };
    const r = await killAllSandboxes(port);
    expect(r.killed).toEqual([]);
    expect(r.errors[0]).toContain("Cannot connect");
  });
});

describe("FakeRunner", () => {
  const job = { runId: "r-abcd1", command: "forge-test" as const, checkoutDir: "/x", timeoutSeconds: 1 };
  it("returns scripted output and records jobs", async () => {
    const f = new FakeRunner({ stdout: "[PASS]", exitCode: 0 });
    expect((await f.run(job)).stdout).toBe("[PASS]");
    expect(f.jobs).toHaveLength(1);
  });
  it("honours abort and the time limit like the real runner", async () => {
    const ctl = new AbortController();
    const p = new FakeRunner({ durationMs: 5000 }).run(job, ctl.signal);
    ctl.abort();
    expect(await p).toMatchObject({ killed: true, exitCode: 137 });
    expect(await new FakeRunner({ durationMs: 3000 }).run({ ...job, timeoutSeconds: 0.05 })).toMatchObject({ timedOut: true });
  });
});
