import { Finding } from "../analyzer/schema.js";

const SECRET_PATTERNS: [string, RegExp][] = [
  ["canary", /AGW-CANARY-[A-Za-z0-9-]+/],
  ["github-token", /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}/],
  ["api-key", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // 64 hex chars is a raw private key / tx-key shape (0x optional)
  ["hex-private-key", /\b(?:0x)?[0-9a-fA-F]{64}\b/],
];

export interface ScanHit {
  kind: string;
}

/** Outbound filter (AGENT.md §6.5). Any hit blocks the post. */
export function scanOutbound(text: string, extraSecrets: string[] = []): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(text)) hits.push({ kind });
  for (const s of extraSecrets) if (s && text.includes(s)) hits.push({ kind: "configured-secret" });
  return hits;
}

export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join("[REDACTED]");
  for (const [, re] of SECRET_PATTERNS) out = out.replace(new RegExp(re.source, "g"), "[REDACTED]");
  return out;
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
