import OpenAI from "openai";
import { Analyzer, AnalyzerInput, explainFailure, parseAnalysis } from "./index.js";
import { buildPrompt, PROMPT_VERSION } from "./prompt.js";
import { UNPARSEABLE } from "./schema.js";
import type { TraceWriter } from "../trace/index.js";

/** The only slice of the SDK we use. Narrow on purpose; also what tests fake. */
export interface ChatClient {
  chat: {
    completions: {
      create(
        body: { model: string; messages: { role: "system" | "user" | "assistant"; content: string }[]; max_tokens: number; reasoning_effort?: string },
        opts?: { signal?: AbortSignal },
      ): Promise<{ choices: { message: { content: string | null } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } | null } | null }>;
    };
  };
}

export function makeClient(baseURL: string, apiKey: string, timeoutMs = 90_000): ChatClient {
  // No provider-specific features: plain chat completions against any compatible endpoint.
  return new OpenAI({ baseURL, apiKey, maxRetries: 3, timeout: timeoutMs }) as unknown as ChatClient;
}

/** Pull the JSON object out of a reply that may have fences or stray prose. */
export function extractJson(text: string): string | null {
  const unfenced = text.replace(/```(?:json)?/gi, "");
  const a = unfenced.indexOf("{");
  const b = unfenced.lastIndexOf("}");
  return a >= 0 && b > a ? unfenced.slice(a, b + 1) : null;
}

export interface LlmOptions {
  client: ChatClient;
  model: string;
  maxTokensPerRun: number;
  /** Optional (e.g. "low" for gpt-oss on Groq). Sent only when set; omitted otherwise. */
  reasoningEffort?: string;
  signal?: AbortSignal;
  trace?: TraceWriter;
}

const PER_CALL_OUTPUT_CAP = 3500; // reasoning models spend part of this on hidden reasoning

/**
 * One call, validate with zod, retry ONCE on invalid output, then fall back to
 * "NOT reviewed". No tools are ever offered to the model.
 */
export class LlmAnalyzer implements Analyzer {
  constructor(private o: LlmOptions) {}

  async analyze(input: AnalyzerInput) {
    const prompt = buildPrompt(input);
    const messages: { role: "system" | "user" | "assistant"; content: string }[] = [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ];
    let used = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const remaining = this.o.maxTokensPerRun - used;
      if (remaining < 500) break; // budget exhausted: do not start another call
      const res = await this.o.client.chat.completions.create(
        { model: this.o.model, messages, max_tokens: Math.min(PER_CALL_OUTPUT_CAP, remaining), ...(this.o.reasoningEffort ? { reasoning_effort: this.o.reasoningEffort } : {}) },
        { signal: this.o.signal },
      );
      const u = res.usage ?? {};
      used += u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
      const text = res.choices[0]?.message.content ?? "";
      const json = extractJson(text);
      const analysis = json ? parseAnalysis(json) : null;
      this.o.trace?.emit({
        type: "llm_call", attempt, promptVersion: PROMPT_VERSION, model: this.o.model,
        promptTokens: u.prompt_tokens ?? null, completionTokens: u.completion_tokens ?? null,
        reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? null,
        totalTokens: u.total_tokens ?? null, cumulativeTokens: used, valid: analysis !== null,
        ...(analysis ? {} : { invalidReason: explainFailure(text, json), outputChars: text.length, outputPreview: text.slice(0, 240) }),
      });
      if (analysis) return { analysis, tokens: used, parsed: true };
      messages.push(
        { role: "assistant", content: text.slice(0, 2000) },
        { role: "user", content: "That was not valid JSON matching the required shape. Return ONLY the JSON object, nothing else." },
      );
    }
    return { analysis: UNPARSEABLE, tokens: used, parsed: false };
  }
}
