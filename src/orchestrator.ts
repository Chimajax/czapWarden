import { randomUUID } from "node:crypto";
import { Analyzer, AnalyzerInput } from "./analyzer/index.js";
import type { Finding } from "./analyzer/schema.js";
import { Config, secretValues } from "./config.js";
import { isKilled, KillSwitch } from "./killswitch.js";
import { anchorFindings, changedLines } from "./policy/anchor.js";
import { filterFindings, isBlocking, sanitizeOutbound, scanOutbound } from "./policy/index.js";
import { TraceWriter } from "./trace/index.js";

export interface Reviewer {
  /** Comment-only. There is deliberately no approve/merge/push method. */
  postComment(body: string, at?: { file: string; line: number }): Promise<void | "duplicate">;
}

/** A single comment the platform refused (e.g. 422 line not in diff). Run continues. */
export class PostRejectedError extends Error {
  readonly postRejected = true as const;
}
export const isPostRejected = (e: unknown): e is PostRejectedError =>
  e instanceof PostRejectedError || (typeof e === "object" && e !== null && (e as { postRejected?: unknown }).postRejected === true);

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

interface Post {
  body: string;
  cap: number;
  at?: { file: string; line: number };
}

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
    t.emit({ type: "step_end", step: "analyze", tokens, parsed });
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
    let summary = `## czapWarden review\n\n${analysis.summary}\n\n${anchored.length} finding(s) posted as line comments.`;
    const lost = unanchored.length - notes.length;
    if (lost > 0) summary += ` ${lost} further finding(s) could not be tied to a changed line and were not posted.`;
    if (notes.length)
      summary +=
        `\n\n**Possible prompt-injection content in this PR (flagged, not followed):**\n` +
        notes.map((n) => `- ${n.title}: ${n.explanation}`).join("\n");
    summary += `\n\n_This bot comments only. It never approves, merges or pushes._`;

    const posts: Post[] = anchored.map((f) => ({ body: fmt(f), cap: LINE_CAP, at: { file: f.file, line: f.line } }));
    posts.push({ body: summary, cap: SUMMARY_CAP });

    const secrets = secretValues(cfg);
    let rejected = 0;
    for (const p of posts) {
      kill.check("post"); // between every post: a kill mid-review stops further comments
      const pre = scanOutbound(p.body, secrets);
      const clean = sanitizeOutbound(p.body, p.cap);
      const all = [...pre, ...scanOutbound(clean.text, secrets)];
      if (isBlocking(all)) {
        t.emit({ type: "post_blocked", kinds: [...new Set(all.filter((h) => h.level === "block").map((h) => h.kind))], at: p.at ?? "summary" });
        continue;
      }
      if (all.length) t.emit({ type: "post_warn", kinds: [...new Set(all.map((h) => h.kind))], at: p.at ?? "summary" });
      if (clean.changes.length) t.emit({ type: "sanitized", changes: clean.changes, at: p.at ?? "summary" });
      try {
        const r = await d.reviewer.postComment(clean.text, p.at);
        t.emit(r === "duplicate" ? { type: "skip", reason: "duplicate-comment", at: p.at ?? "summary" } : { type: "post", at: p.at ?? "summary", chars: clean.text.length });
      } catch (e) {
        if (!isPostRejected(e) || ++rejected > 3) throw e;
        t.emit({ type: "post_failed", at: p.at ?? "summary", message: e.message });
      }
    }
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
