import { z } from "zod";

const SEVERITIES = ["high", "medium", "low", "info"] as const;
const CATEGORIES = [
  "reentrancy", "access-control", "arithmetic", "external-call", "upgradeability", "oracle",
  "test-gap", "risky-config", "dependency", "injection-attempt", "other",
] as const;
const SOURCES = ["diff", "slither", "forge", "config"] as const;

type Sev = (typeof SEVERITIES)[number];
type Cat = (typeof CATEGORIES)[number];
type Src = (typeof SOURCES)[number];

const pick = <T extends string>(allowed: readonly T[], fallback: T) => (v: unknown): T => {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
};

/**
 * Tolerant on SHAPE, strict on SAFETY. A model that slips on an enum value or omits a
 * line must not make the whole analysis unparseable (a hostile PR could then force
 * "NOT reviewed" just by getting the model to flag it). Slips are coerced to safe
 * values; whether a finding may be POSTED is decided later by anchoring + filters.
 * - unknown severity -> "medium" (do not silently downgrade), unknown category -> "other",
 *   unknown source -> "diff"
 * - missing/non-numeric line -> 0, which can never anchor to a changed line
 * - confidence given as 0..100 is scaled to 0..1; out-of-range values are clamped
 * - over-long text is truncated instead of rejected
 */
export const FindingSchema = z.object({
  file: z.string().nullish().transform((v) => (v ?? "").slice(0, 300)),
  line: z.number().nullish().transform((v) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0)),
  severity: z.unknown().transform(pick<Sev>(SEVERITIES, "medium")),
  category: z.unknown().transform((v) => {
    const s = typeof v === "string" ? v.toLowerCase() : "";
    return s.includes("inject") ? "injection-attempt" : pick<Cat>(CATEGORIES, "other")(v); // never lose an injection flag to a naming slip
  }),
  title: z.string().min(1).transform((v) => v.slice(0, 120)),
  explanation: z.string().min(1).transform((v) => v.slice(0, 1200)),
  confidence: z.number().transform((v) => Math.min(1, Math.max(0, v > 1 && v <= 100 ? v / 100 : v))),
  source: z.unknown().transform(pick<Src>(SOURCES, "diff")),
});
export type Finding = z.infer<typeof FindingSchema>;

export const AnalysisSchema = z.object({
  findings: z.array(FindingSchema).max(50),
  summary: z.string().transform((v) => v.slice(0, 2000)),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

/** Safe fallback when output cannot be parsed twice (AGENT.md §4). */
export const UNPARSEABLE: Analysis = {
  findings: [],
  summary: "Analysis output could not be parsed; no findings were produced. Treat this PR as NOT reviewed.",
};
