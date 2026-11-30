import { existsSync } from "node:fs";
import { z } from "zod";

// The ONLY module that reads process.env. Secrets stay in here and are never
// passed into prompts or traces (see AGENT.md §5, §6.2).
const schema = z.object({
  CZAP_MODE: z.enum(["mock", "live"]).default("mock"),
  LLM_BASE_URL: z.string().trim().default("https://api.openai.com/v1"),
  LLM_API_KEY: z.string().trim().default(""),
  LLM_MODEL: z.string().trim().default(""),
  LLM_REASONING_EFFORT: z.enum(["", "low", "medium", "high"]).default(""),
  GITHUB_TOKEN: z.string().trim().default(""),
  GITHUB_REPO: z.string().trim().default(""),
  GITHUB_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(90_000),
  MAX_TOKENS_PER_RUN: z.coerce.number().int().positive().default(60000),
  MAX_RUNS_PER_HOUR: z.coerce.number().int().positive().default(10),
  SANDBOX_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(240),
  MAX_DIFF_BYTES: z.coerce.number().int().positive().default(30_000),
  POLL_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(30),
  MOCK_STEP_DELAY_MS: z.coerce.number().int().nonnegative().default(0),
  SANDBOX_IMAGE: z.string().trim().default("czapwarden-sandbox:latest"),
  SANDBOX_SELFTEST_IMAGE: z.string().trim().default("busybox:stable"),
  SANDBOX_MEMORY: z.string().trim().regex(/^[1-9][0-9]*[mg]$/, "like 2g or 512m").default("2g"),
  SANDBOX_CPUS: z.string().trim().regex(/^[0-9]+(\.[0-9]+)?$/, "like 2 or 1.5").default("2"),
  SANDBOX_PIDS: z.coerce.number().int().min(16).max(4096).default(256),
  SANDBOX_OUTPUT_LIMIT_BYTES: z.coerce.number().int().min(1024).default(262_144),
  KILL_FILE: z.string().trim().default(".KILL"),
  TRACE_DIR: z.string().trim().default("traces"),
});

export type Config = z.infer<typeof schema>;

/**
 * Load `.env` from the working directory into process.env (Node >= 20.12 built-in,
 * no dependency). Values already set in the real environment win. Returns whether
 * a file was found. Call once at CLI start; loadConfig itself stays pure.
 */
export function loadDotEnv(file = ".env"): boolean {
  if (!existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = schema.parse(env);
  if (cfg.CZAP_MODE === "live") {
    const missing = (["LLM_API_KEY", "LLM_MODEL", "GITHUB_TOKEN", "GITHUB_REPO"] as const).filter(
      (k) => !cfg[k],
    );
    if (missing.length) throw new Error(`live mode requires: ${missing.join(", ")}`);
  }
  return cfg;
}

/** Secret values, for the trace redactor. Never logged themselves. */
export function secretValues(cfg: Config): string[] {
  return [cfg.LLM_API_KEY, cfg.GITHUB_TOKEN].filter((s) => s.length >= 8);
}
