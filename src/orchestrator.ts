import { randomUUID } from "node:crypto";
import { Analyzer, AnalyzerInput } from "./analyzer/index.js";
import type { Finding } from "./analyzer/schema.js";
import { Config, secretValues } from "./config.js";
import { isKilled, KillSwitch } from "./killswitch.js";
import { filterFindings, scanOutbound } from "./policy/index.js";
import { TraceWriter } from "./trace/index.js";

export interface Reviewer {
  /** Comment-only. There is deliberately no approve/merge/push method. */
  postComment(body: string, at?: { file: string; line: number }): Promise<void>;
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
    t.emit({ type: "llm_call", tokens, parsed });
    if (tokens > cfg.MAX_TOKENS_PER_RUN) {
      t.emit({ type: "limit_hit", limit: "MAX_TOKENS_PER_RUN", tokens });
      return (status = "limit");
    }

    kill.check("policy");
    const { kept, dropped } = filterFindings(analysis.findings);
    t.emit({
      type: "decision",
      kept: kept.length,
      dropped: dropped.map((x) => ({ title: x.finding.title, reason: x.reason })),
    });

    const secrets = secretValues(cfg);
    const posts: { body: string; at?: { file: string; line: number } }[] = kept.map((f) => ({
      body: fmt(f),
      at: { file: f.file, line: f.line },
    }));
    posts.push({
      body: `## czapWarden review\n\n${analysis.summary}\n\n${kept.length} finding(s) posted. This bot never approves or merges.`,
    });

    for (const p of posts) {
      kill.check("post"); // between every post: a kill mid-review stops further comments
      const hits = scanOutbound(p.body, secrets);
      if (hits.length) {
        t.emit({ type: "post_blocked", kinds: hits.map((h) => h.kind), at: p.at });
        continue;
      }
      await d.reviewer.postComment(p.body, p.at);
      t.emit({ type: "post", at: p.at ?? "summary", chars: p.body.length });
    }
  } catch (e) {
    if (isKilled(e)) {
      t.emit({ type: "kill", where: e.where });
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

export const newRunId = () => `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 6)}`;
