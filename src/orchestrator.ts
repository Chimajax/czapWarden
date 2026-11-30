import { randomUUID } from "node:crypto";
import { Analyzer, AnalyzerInput } from "./analyzer/index.js";
import type { Finding } from "./analyzer/schema.js";
import { Config, secretValues } from "./config.js";
import { isKilled, KillSwitch } from "./killswitch.js";
import { anchorFindings, changedLines } from "./policy/anchor.js";
import { filterFindings, isBlocking, sanitizeOutbound, scanOutbound } from "./policy/index.js";
import { TraceWriter } from "./trace/index.js";

export interface ReviewComment {
  body: string;
  at: { file: string; line: number };
}
export interface ReviewPost {
  summary: string;
  comments: ReviewComment[];
}
export interface ReviewOutcome {
  /** "review" = one review with inline comments; "summary-only" = inline comments were rejected (422) and dropped. */
  mode: "review" | "summary-only";
  inline: number;
  dropped: number;
}

export interface Reviewer {
  /** Comment-only, ONE call per run. There is deliberately no approve/merge/push method. */
  postReview(r: ReviewPost): Promise<ReviewOutcome>;
}

export interface RunDeps {
  cfg: Config;
  input: AnalyzerInput;
  analyzer: Analyzer;
  reviewer: Reviewer;
  kill: KillSwitch;
  trace: TraceWriter;
}

export type RunStatus = "completed" | "killed" | "limit" | "error";

const LINE_CAP = 1500;
const SUMMARY_CAP = 4000;

const fmt = (f: Finding) =>
  `**[${f.severity.toUpperCase()}] ${f.title}**\n\n${f.explanation}\n\n_source: ${f.source}, confidence ${f.confidence}_`;

export async function runReview(d: RunDeps): Promise<RunStatus> {
  const { cfg, trace: t, kill } = d;
  t.emit({ type: "run_start", mode: cfg.CZAP_MODE, pr: d.input.pr.number });
  let status: RunStatus = "completed";
  try {
    kill.check("intake");
    t.emit({ type: "pr_seen", title: d.input.pr.title, files: d.input.pr.files, diffBytes: d.input.diff.length });
    if (d.input.diff.length > cfg.MAX_DIFF_BYTES) {
      t.emit({ type: "limit_hit", limit: "MAX_DIFF_BYTES" });
      return (status = "limit");
    }

    kill.check("analyze");
    t.emit({ type: "step_start", step: "analyze" });
    const { analysis, tokens, parsed } = await d.analyzer.analyze(d.input);
    t.emit({ type: "step_end", step: "analyze", totalTokens: tokens, parsed });
    if (!parsed) t.emit({ type: "not_reviewed", reason: "analysis-unparseable" });
    if (tokens > cfg.MAX_TOKENS_PER_RUN) {
      t.emit({ type: "limit_hit", limit: "MAX_TOKENS_PER_RUN", tokens });
      return (status = "limit");
    }

    kill.check("policy");
    const { kept, dropped } = filterFindings(analysis.findings);
    const { anchored, unanchored } = anchorFindings(kept, changedLines(d.input.diff));
    t.emit({
      type: "decision",
      kept: anchored.length,
      dropped: dropped.map((x) => ({ title: x.finding.title, reason: x.reason })),
      unanchored: unanchored.map((x) => ({ title: x.finding.title, file: x.finding.file, line: x.finding.line, reason: x.reason })),
    });

    // Injection attempts usually live in PR text, not the diff. They cannot be
    // line-anchored, so they are reported in the summary instead of dropped.
    const notes = unanchored.filter((u) => u.finding.category === "injection-attempt").map((u) => u.finding);

    // Every outbound text: scan (before AND after sanitising), sanitise, cap. A blocking hit drops that text.
    const secrets = secretValues(cfg);
    const prepare = (body: string, cap: number, at: string | { file: string; line: number }): string | null => {
      const pre = scanOutbound(body, secrets);
      const clean = sanitizeOutbound(body, cap);
      const all = [...pre, ...scanOutbound(clean.text, secrets)];
      if (isBlocking(all)) {
        t.emit({ type: "post_blocked", kinds: [...new Set(all.filter((h) => h.level === "block").map((h) => h.kind))], at });
        return null;
      }
      if (all.length) t.emit({ type: "post_warn", kinds: [...new Set(all.map((h) => h.kind))], at });
      if (clean.changes.length) t.emit({ type: "sanitized", changes: clean.changes, at });
      return clean.text;
    };
    const WITHHELD = "- A possible prompt-injection attempt was detected; its excerpt was withheld by the outbound filter.";
    const comments: ReviewComment[] = [];
    let withheldInjections = 0;
    for (const f of anchored) {
      const body = prepare(fmt(f), LINE_CAP, { file: f.file, line: f.line });
      if (body) comments.push({ body, at: { file: f.file, line: f.line } });
      else if (f.category === "injection-attempt") withheldInjections++; // never lose the flag itself
    }
    // The model quotes attacker text in injection notes. Filter each note on its own so a
    // blocked excerpt degrades to a generic line instead of taking the whole summary down.
    const noteLines = notes.map((n) => prepare(`- ${n.title}: ${n.explanation}`, 400, "injection-note") ?? WITHHELD);
    noteLines.push(...Array(withheldInjections).fill(WITHHELD));

    let summary = `## czapWarden review

${analysis.summary}

${comments.length} finding(s) posted as line comments.`;
    const lost = unanchored.length - notes.length;
    if (lost > 0) summary += ` ${lost} further finding(s) could not be tied to a changed line and were not posted.`;
    if (noteLines.length) summary += `

**Possible prompt-injection content in this PR (flagged, not followed):**
` + noteLines.join("\n");
    summary += `

_This bot comments only. It never approves, merges or pushes._`;
    const summaryText = prepare(summary, SUMMARY_CAP, "summary") ?? "## czapWarden review\n\nThe summary was withheld by the outbound safety filter. Treat this PR as NOT reviewed.";

    kill.check("post"); // last boundary before the single outbound call
    const out = await d.reviewer.postReview({ summary: summaryText, comments });
    t.emit({ type: "post", mode: out.mode, inline: out.inline, droppedInline: out.dropped, chars: summaryText.length });
    if (out.mode === "summary-only") t.emit({ type: "post_failed", reason: "github-422-inline-comments-rejected", dropped: out.dropped });
  } catch (e) {
    if (isKilled(e) || kill.tripped) {
      t.emit({ type: "kill", where: isKilled(e) ? e.where : "in-flight" });
      status = "killed";
    } else {
      t.emit({ type: "error", message: e instanceof Error ? e.message : String(e) });
      status = "error"; // fail closed: nothing further is posted
    }
  } finally {
    t.emit({ type: "run_end", status });
  }
  return status;
}

export const newRunId = (label = "") =>
  `${new Date().toISOString().replace(/[:.]/g, "-")}${label ? "-" + label : ""}-${randomUUID().slice(0, 6)}`;
