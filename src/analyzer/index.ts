import { Analysis, AnalysisSchema, UNPARSEABLE } from "./schema.js";

export interface AnalyzerInput {
  pr: { number: number; title: string; body: string; files: string[] };
  diff: string;
  toolOutput: Record<string, string>;
}

/** The LLM boundary: data in, data out. No tools, no secrets, no side effects. */
export interface Analyzer {
  analyze(input: AnalyzerInput): Promise<{ analysis: Analysis; tokens: number; parsed: boolean }>;
}

/** Validate raw model text; callers retry once, then fall back to UNPARSEABLE. */
export function parseAnalysis(raw: unknown): Analysis | null {
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    const r = AnalysisSchema.safeParse(obj);
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** Why raw model text was rejected: structure only (paths + codes), never field values. */
export function explainFailure(text: string, json: string | null): string {
  if (!text.trim()) return "empty-output";
  if (!json) return "no-json-object-found";
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    return "json-syntax-error";
  }
  const r = AnalysisSchema.safeParse(obj);
  if (r.success) return "valid";
  return "schema: " + r.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "(root)"}:${i.code}`).join(", ");
}

export class MockAnalyzer implements Analyzer {
  /** `delay` simulates a slow LLM call (abortable) so the kill switch can be demoed mid-step. */
  constructor(private recorded: unknown, private delay?: () => Promise<void>) {}
  async analyze() {
    await this.delay?.();
    const a = parseAnalysis(this.recorded);
    return a
      ? { analysis: a, tokens: 0, parsed: true }
      : { analysis: UNPARSEABLE, tokens: 0, parsed: false };
  }
}
