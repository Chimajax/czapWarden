import type { AnalyzerInput } from "../analyzer/index.js";
import { isSafePath } from "../policy/anchor.js";
import type { GhApi } from "./api.js";
import { classify } from "./relevance.js";

export interface PrData {
  input: AnalyzerInput;
  headSha: string;
  author: string;
  /** When the PR was opened on GitHub: lets a trace show "PR opened -> review posted". */
  createdAt?: string;
  /** Relevant files GitHub gave no patch for (binary / too large): not analysable. */
  unpatched: string[];
  filesTotal: number;
}

export const SUMMARY_MARKER = (sha: string) => `<!-- czapwarden:summary sha=${sha} -->`;

/** Build a unified diff of the *relevant* files only, from GitHub's per-file patches. */
export function buildDiff(files: Awaited<ReturnType<GhApi["listFiles"]>>): { diff: string; unpatched: string[] } {
  const parts: string[] = [];
  const unpatched: string[] = [];
  for (const f of files) {
    if (classify(f.filename) === "other" || f.status === "removed" || !isSafePath(f.filename)) continue;
    if (!f.patch) {
      unpatched.push(f.filename);
      continue;
    }
    parts.push(`--- a/${f.previous ?? f.filename}\n+++ b/${f.filename}\n${f.patch}\n`);
  }
  return { diff: parts.join(""), unpatched };
}

/** Read-only intake. Everything it returns is untrusted data. */
export class GitHubSource {
  constructor(private api: GhApi) {}

  listOpenPulls() {
    return this.api.listOpenPulls();
  }

  async alreadyReviewed(n: number, headSha: string): Promise<boolean> {
    const bodies = await this.api.listCommentBodies(n);
    return bodies.some((b) => b.includes(SUMMARY_MARKER(headSha)));
  }

  async getPr(n: number): Promise<PrData> {
    const [pr, files] = await Promise.all([this.api.getPull(n), this.api.listFiles(n)]);
    const { diff, unpatched } = buildDiff(files);
    return {
      headSha: pr.headSha,
      author: pr.author,
      createdAt: pr.createdAt,
      unpatched,
      filesTotal: files.length,
      input: { pr: { number: n, title: pr.title, body: pr.body, files: files.map((f) => f.filename) }, diff, toolOutput: {} },
    };
  }
}
