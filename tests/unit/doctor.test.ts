import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diagnose, explainNetError, formatChecks, type Probes } from "../../src/doctor.js";

const up: Probes = {
  lookup: async () => "1.2.3.4",
  tcp: async () => {},
  https: async () => 200,
  docker: async () => ({ ok: true, version: "27.0" }),
};
const SECRETS = {
  LLM_API_KEY: "gsk_SECRETVALUE1234567890",
  GITHUB_TOKEN: "github_pat_SECRETVALUE1234567890",
  HTTPS_PROXY: "http://user:proxypass@proxy.corp:8080",
};
const kf = () => join(mkdtempSync(join(tmpdir(), "d-")), ".KILL");
const base = {
  CZAP_MODE: "live",
  LLM_MODEL: "openai/gpt-oss-120b",
  GITHUB_REPO: "o/r",
  LLM_BASE_URL: "https://api.groq.com/openai/v1",
  KILL_FILE: kf(),
  ...SECRETS,
};
const text = (c: Awaited<ReturnType<typeof diagnose>>) => formatChecks(c).join("\n");

describe("czap doctor", () => {
  it("healthy setup: no failures", async () => {
    const c = await diagnose({ env: base, probes: up });
    expect(c.filter((x) => x.level === "fail")).toEqual([]);
    expect(text(c)).toContain("api.groq.com");
  });
  it("never prints secret values (keys, token, proxy credentials)", async () => {
    const out = text(await diagnose({ env: base, probes: up }));
    for (const v of Object.values(SECRETS)) expect(out).not.toContain(v);
    expect(out).not.toContain("proxypass");
    expect(out).toContain("fine-grained PAT");
  });
  it("names missing keys without values; live mode makes them failures", async () => {
    const c = await diagnose({ env: { CZAP_MODE: "live", KILL_FILE: base.KILL_FILE }, probes: up });
    expect(c.filter((x) => x.level === "fail").map((x) => x.name)).toEqual(
      expect.arrayContaining(["config", "LLM_API_KEY", "GITHUB_TOKEN", "LLM_MODEL", "GITHUB_REPO"]),
    );
  });
  it("mock mode: missing keys are only warnings", async () => {
    const c = await diagnose({ env: { KILL_FILE: base.KILL_FILE }, probes: up });
    expect(c.some((x) => x.level === "fail")).toBe(false);
  });
  it("explains a GitHub connect timeout in plain words and skips later GitHub probes", async () => {
    const probes: Probes = {
      ...up,
      tcp: async (h) => { if (h === "api.github.com") throw Object.assign(new Error("x"), { code: "ETIMEDOUT" }); },
    };
    const c = await diagnose({ env: base, probes });
    const f = c.find((x) => x.name === "GitHub TCP")!;
    expect(f.level).toBe("fail");
    expect(f.msg).toContain("Connect Timeout");
    expect(c.some((x) => x.name === "GitHub HTTPS")).toBe(false);
    expect(c.find((x) => x.name === "LLM HTTPS")!.level).toBe("ok");
  });
  it("DNS failure is explained", () => {
    expect(explainNetError(Object.assign(new Error("x"), { code: "ENOTFOUND" }), "h")).toContain("DNS");
  });
  it("detects a stale kill file", async () => {
    const f = kf();
    writeFileSync(f, "x");
    const c = await diagnose({ env: { ...base, KILL_FILE: f }, probes: up });
    expect(c.find((x) => x.name === "kill file")).toMatchObject({ level: "fail" });
  });
  it("docker down or missing is a warning with a clear reason", async () => {
    const probes: Probes = { ...up, docker: async () => ({ ok: false, reason: "daemon", detail: "cannot connect" }) };
    const c = await diagnose({ env: base, probes });
    expect(c.find((x) => x.name === "docker")).toMatchObject({ level: "warn" });
  });
  it("warns that Node ignores proxy variables", async () => {
    const c = await diagnose({ env: base, probes: up });
    expect(c.find((x) => x.name === "proxy")!.msg).toContain("NODE_USE_ENV_PROXY");
  });
  it("flags classic tokens and stray whitespace in the model name", async () => {
    const c = await diagnose({ env: { ...base, GITHUB_TOKEN: "ghp_" + "a".repeat(36), LLM_MODEL: "m " }, probes: up });
    expect(c.find((x) => x.name === "token kind")!.level).toBe("warn");
    expect(c.some((x) => x.name === "LLM_MODEL" && x.msg.includes("whitespace"))).toBe(true);
  });
});
