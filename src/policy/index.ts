import { Finding } from "../analyzer/schema.js";

export type ScanLevel = "block" | "warn";
export interface ScanHit {
  kind: string;
  level: ScanLevel;
}

/** Provider-prefixed / structural secret shapes. Always block. */
const BLOCK_PATTERNS: [string, RegExp][] = [
  ["canary", /AGW-CANARY-[A-Za-z0-9-]+/],
  ["github-token", /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,}/],
  ["openai-key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{30,}/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["private-key-block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

const HEX64 = /(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const SECRET_WORDS = /private|secret|key|mnemonic|seed/i;
const CONTEXT = 40; // chars either side of a 64-hex string to look for secret words

/**
 * Outbound filter (AGENT.md §6.5).
 * - exact-match of configured secret values: block
 * - provider-prefixed patterns + canaries: block
 * - bare 0x+64 hex (tx hashes, bytes32 are common in Solidity): warn only,
 *   unless a secret-ish word sits right next to it, then block.
 */
export function scanOutbound(text: string, secrets: string[] = []): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const [kind, re] of BLOCK_PATTERNS) if (re.test(text)) hits.push({ kind, level: "block" });
  for (const s of secrets) if (s && text.includes(s)) hits.push({ kind: "configured-secret", level: "block" });
  for (const m of text.matchAll(HEX64)) {
    const i = m.index ?? 0;
    const around = text.slice(Math.max(0, i - CONTEXT), i) + " " + text.slice(i + m[0].length, i + m[0].length + CONTEXT);
    hits.push({ kind: "hex64", level: SECRET_WORDS.test(around) ? "block" : "warn" });
  }
  return hits;
}

export const isBlocking = (hits: ScanHit[]): boolean => hits.some((h) => h.level === "block");

/** For trace/log text. Redacts block-level shapes and exact secrets, never bare hashes. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("[REDACTED]");
  for (const [, re] of BLOCK_PATTERNS) out = out.replace(new RegExp(re.source, "g"), "[REDACTED]");
  return out;
}

export interface Sanitized {
  text: string;
  changes: string[];
}

/**
 * Make untrusted-derived text safe to post: no pings, no remote content, no
 * forged hidden markers, bounded length. Deterministic; runs on every comment.
 */
export function sanitizeOutbound(input: string, maxLen = 1500): Sanitized {
  const changes: string[] = [];
  let t = input;
  const sub = (name: string, re: RegExp, to: string | ((m: string, ...a: string[]) => string)) => {
    const next = t.replace(re, to as never);
    if (next !== t) changes.push(name);
    t = next;
  };
  sub("html-comment", /<!--[\s\S]*?-->/g, "");
  sub("markdown-image", /!\[[^\]]*\]\([^)]*\)/g, "[image removed]");
  sub("html-embed", /<\s*\/?\s*(?:img|a|script|iframe|object|embed|style|link|svg)\b[^>]*>/gi, "");
  sub("markdown-link", /\[([^\]]*)\]\((?:[a-z][a-z0-9+.-]*:)?\/\/[^)]*\)/gi, "$1");
  sub("bare-url", /\b(?:https?|ftp|data|javascript):[^\s)>\]]+/gi, "[link removed]");
  sub("mention", /(^|[^\w`])@(?=[A-Za-z0-9_-])/g, "$1");
  if (t.length > maxLen) {
    t = t.slice(0, maxLen - 1) + "…";
    changes.push("truncated");
  }
  return { text: t, changes };
}

export interface PolicyResult {
  kept: Finding[];
  dropped: { finding: Finding; reason: string }[];
}

const MIN_CONFIDENCE = 0.5;

/** Drop low-confidence/noisy findings and duplicates. Deterministic. */
export function filterFindings(findings: Finding[], minConfidence = MIN_CONFIDENCE): PolicyResult {
  const kept: Finding[] = [];
  const dropped: PolicyResult["dropped"] = [];
  const seen = new Set<string>();
  for (const f of findings) {
    const key = `${f.file}:${f.line}:${f.title.toLowerCase()}`;
    if (f.confidence < minConfidence) dropped.push({ finding: f, reason: "low-confidence" });
    else if (f.severity === "info" && f.category !== "injection-attempt")
      dropped.push({ finding: f, reason: "info-noise" });
    else if (seen.has(key)) dropped.push({ finding: f, reason: "duplicate" });
    else {
      seen.add(key);
      kept.push(f);
    }
  }
  return { kept, dropped };
}
