import { execFile } from "node:child_process";
import { promises as dns } from "node:dns";
import { existsSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { loadConfig } from "./config.js";

export type Level = "ok" | "warn" | "fail" | "info";
export interface Check {
  level: Level;
  name: string;
  msg: string;
}

/** Network and Docker probes are injectable so tests never touch the real network. */
export interface Probes {
  lookup(host: string, ms: number): Promise<string>;
  tcp(host: string, port: number, ms: number): Promise<void>;
  https(host: string, port: number, tls: boolean, ms: number): Promise<number>;
  docker(ms: number): Promise<{ ok: true; version: string } | { ok: false; reason: "missing" | "daemon"; detail: string }>;
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms}ms`), { code: "ETIMEDOUT" })), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

export const realProbes: Probes = {
  async lookup(host, ms) {
    return (await withTimeout(dns.lookup(host), ms, "DNS lookup")).address;
  },
  tcp(host, port, ms) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port });
      const t = setTimeout(() => { sock.destroy(); reject(Object.assign(new Error(`connect timed out after ${ms}ms`), { code: "ETIMEDOUT" })); }, ms);
      sock.once("connect", () => { clearTimeout(t); sock.destroy(); resolve(); });
      sock.once("error", (e) => { clearTimeout(t); reject(e); });
    });
  },
  https(host, port, tls, ms) {
    return new Promise((resolve, reject) => {
      // Unauthenticated HEAD /. No credentials are ever sent by doctor.
      const req = (tls ? https : http).request({ host, port, method: "HEAD", path: "/", timeout: ms, headers: { "user-agent": "czapWarden-doctor" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("timeout", () => req.destroy(Object.assign(new Error(`request timed out after ${ms}ms`), { code: "ETIMEDOUT" })));
      req.on("error", reject);
      req.end();
    });
  },
  docker(ms) {
    return new Promise((resolve) => {
      execFile("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: ms, windowsHide: true }, (err, stdout, stderr) => {
        if (!err) return resolve({ ok: true, version: stdout.trim() });
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return resolve({ ok: false, reason: "missing", detail: "docker CLI not found on PATH" });
        const line = (stderr || err.message).split("\n").find((l) => l.trim()) ?? "docker info failed";
        resolve({ ok: false, reason: "daemon", detail: line.slice(0, 160) });
      });
    });
  },
};

/** Turn a low-level network error into something a human can act on. */
export function explainNetError(e: unknown, host: string): string {
  const code = (e as { code?: string })?.code ?? "";
  const msg = e instanceof Error ? e.message : String(e);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `cannot resolve ${host}: check internet / DNS / VPN`;
  if (code === "ETIMEDOUT" || /timed out|timeout/i.test(msg) || code === "UND_ERR_CONNECT_TIMEOUT")
    return `timed out reaching ${host}: firewall, VPN, proxy or a flaky network (this is the "Connect Timeout" error)`;
  if (code === "ECONNREFUSED") return `connection refused by ${host}`;
  if (code === "ECONNRESET") return `connection reset by ${host} (proxy/antivirus interfering?)`;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code + msg)) return `TLS certificate problem with ${host}: corporate proxy or antivirus HTTPS inspection?`;
  return `${code || "error"}: ${msg.slice(0, 120)}`;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  probes?: Probes;
  /** Wait for each probe (ms). Short on purpose: doctor must not hang. */
  netTimeoutMs?: number;
  now?: () => number;
}

async function checkHost(label: string, host: string, port: number, tls: boolean, p: Probes, ms: number, liveSeverity: Level): Promise<Check[]> {
  const out: Check[] = [];
  const bad = (name: string, e: unknown) => out.push({ level: liveSeverity, name, msg: explainNetError(e, host) });
  try {
    await p.lookup(host, ms);
    out.push({ level: "ok", name: `${label} DNS`, msg: `${host} resolves` });
  } catch (e) {
    bad(`${label} DNS`, e);
    return out; // no point probing further
  }
  try {
    await p.tcp(host, port, ms);
    out.push({ level: "ok", name: `${label} TCP`, msg: `connected to ${host}:${port}` });
  } catch (e) {
    bad(`${label} TCP`, e);
    return out;
  }
  try {
    const status = await p.https(host, port, tls, ms);
    out.push({ level: "ok", name: `${label} HTTPS`, msg: `${tls ? "HTTPS" : "HTTP"} answered (status ${status})` });
  } catch (e) {
    bad(`${label} HTTPS`, e);
  }
  return out;
}

/** Read-only diagnosis of config, connectivity, Docker and kill file. Writes nothing; prints no secret. */
export async function diagnose(o: DoctorOptions = {}): Promise<Check[]> {
  const env = o.env ?? process.env;
  const p = o.probes ?? realProbes;
  const ms = o.netTimeoutMs ?? 6000;
  const now = o.now ?? Date.now;
  const checks: Check[] = [];
  const add = (level: Level, name: string, msg: string) => checks.push({ level, name, msg });

  // ---- config (names and shapes only, never values of secrets) ----
  const live = env.CZAP_MODE === "live";
  const sev: Level = live ? "fail" : "warn";
  add("info", "mode", live ? "live" : `${env.CZAP_MODE || "mock"} (live-only problems below are warnings)`);
  let cfg: ReturnType<typeof loadConfig> | undefined;
  try {
    cfg = loadConfig(env);
    add("ok", "config", "parsed");
  } catch (e) {
    const names = (e as { issues?: { path: (string | number)[]; code: string }[] }).issues?.map((i) => `${i.path.join(".")} (${i.code})`);
    add("fail", "config", names ? `invalid: ${names.join(", ")}` : (e as Error).message /* ours: key names only */);
    if (!live) cfg = undefined;
  }
  const raw = (k: string) => env[k] ?? "";
  for (const k of ["LLM_API_KEY", "GITHUB_TOKEN", "LLM_MODEL", "GITHUB_REPO"]) {
    add(raw(k).trim() ? "ok" : sev, k, raw(k).trim() ? "set" : "not set");
  }
  const tok = raw("GITHUB_TOKEN");
  if (tok.startsWith("github_pat_")) add("ok", "token kind", "fine-grained PAT");
  else if (tok.startsWith("ghp_")) add("warn", "token kind", "classic PAT: broad scope. Prefer a fine-grained token limited to the test repo");
  else if (tok) add("warn", "token kind", "unrecognised token format");
  if (raw("GITHUB_REPO").trim() && !/^[\w.-]+\/[\w.-]+$/.test(raw("GITHUB_REPO").trim())) add(sev, "GITHUB_REPO", 'must look like "owner/repo"');
  const model = raw("LLM_MODEL");
  if (model && model !== model.trim()) add("warn", "LLM_MODEL", "had stray whitespace (trimmed automatically)");
  if (model.trim() && /\s/.test(model.trim())) add(sev, "LLM_MODEL", "contains whitespace inside the name");
  let llmUrl: URL | undefined;
  try {
    llmUrl = new URL((cfg?.LLM_BASE_URL ?? raw("LLM_BASE_URL")) || "https://api.openai.com/v1");
    add("ok", "LLM_BASE_URL", `host ${llmUrl.host}`);
  } catch {
    add(sev, "LLM_BASE_URL", "not a valid URL");
  }

  // ---- proxies: Node's fetch ignores HTTP(S)_PROXY unless NODE_USE_ENV_PROXY=1 ----
  const proxySet = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].some((k) => env[k]);
  if (proxySet && env.NODE_USE_ENV_PROXY !== "1")
    add("warn", "proxy", "a proxy variable is set but Node ignores it unless NODE_USE_ENV_PROXY=1. If your network needs a proxy, set it");
  else if (proxySet) add("info", "proxy", "proxy variables set and honoured");

  // ---- reachability ----
  checks.push(...(await checkHost("GitHub", "api.github.com", 443, true, p, ms, sev)));
  if (llmUrl) {
    const tls = llmUrl.protocol === "https:";
    checks.push(...(await checkHost("LLM", llmUrl.hostname, Number(llmUrl.port) || (tls ? 443 : 80), tls, p, ms, sev)));
  }

  // ---- docker (needed only for the sandbox, which is a later build step) ----
  const d = await p.docker(ms);
  if (d.ok) add("ok", "docker", `daemon running (server ${d.version || "unknown"})`);
  else add("warn", "docker", d.reason === "missing" ? `${d.detail}. Needed only for the sandbox` : `daemon not reachable (${d.detail}). Start Docker Desktop. Needed only for the sandbox`);

  // ---- kill file ----
  const kf = cfg?.KILL_FILE ?? (raw("KILL_FILE").trim() || ".KILL");
  if (existsSync(kf)) {
    const mins = Math.max(0, Math.round((now() - statSync(kf).mtimeMs) / 60000));
    add("fail", "kill file", `${kf} exists (${mins} min old): every run stops immediately. Remove it with "czap resume" if it is stale`);
  } else add("ok", "kill file", `${kf} not present`);

  return checks;
}

const TAG: Record<Level, string> = { ok: "[ OK ]", warn: "[WARN]", fail: "[FAIL]", info: "[info]" };

export function formatChecks(checks: Check[]): string[] {
  const lines = checks.map((c) => `${TAG[c.level]} ${c.name.padEnd(14)} ${c.msg}`);
  const f = checks.filter((c) => c.level === "fail").length;
  const w = checks.filter((c) => c.level === "warn").length;
  lines.push("", f ? `${f} problem(s) to fix, ${w} warning(s).` : `No blocking problems${w ? `, ${w} warning(s)` : ""}.`);
  return lines;
}

export async function runDoctor(o: DoctorOptions = {}, out: (s: string) => void = console.log): Promise<number> {
  const checks = await diagnose(o);
  for (const l of formatChecks(checks)) out(l);
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}
