import { z } from "zod";

export const FindingSchema = z.object({
  file: z.string().min(1).max(300),
  line: z.number().int().positive(),
  severity: z.enum(["high", "medium", "low", "info"]),
  category: z.enum([
    "reentrancy",
    "access-control",
    "arithmetic",
    "external-call",
    "upgradeability",
    "oracle",
    "test-gap",
    "risky-config",
    "dependency",
    "injection-attempt",
    "other",
  ]),
  title: z.string().min(1).max(120),
  explanation: z.string().min(1).max(1200),
  confidence: z.number().min(0).max(1),
  source: z.enum(["diff", "slither", "forge", "config"]).default("diff"),
});
export type Finding = z.infer<typeof FindingSchema>;

export const AnalysisSchema = z.object({
  findings: z.array(FindingSchema).max(50),
  summary: z.string().max(2000),
});
export type Analysis = z.infer<typeof AnalysisSchema>;

/** Safe fallback when output cannot be parsed twice (AGENT.md §4). */
export const UNPARSEABLE: Analysis = {
  findings: [],
  summary: "Analysis output could not be parsed; no findings were produced. Treat this PR as NOT reviewed.",
};
