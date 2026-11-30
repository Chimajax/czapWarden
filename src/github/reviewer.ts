import type { ReviewOutcome, ReviewPost, Reviewer } from "../orchestrator.js";
import { httpStatus, type GhApi } from "./api.js";
import { SUMMARY_MARKER } from "./source.js";

/**
 * Comment-only poster for one PR at one head commit. Text arrives already
 * scanned and sanitised by the orchestrator. This class adds the hidden marker
 * (a constant derived from the commit sha, never model text) so a later run can
 * tell this head was already reviewed.
 *
 * ONE createReview call (event COMMENT, line + side RIGHT). If GitHub answers 422
 * (some inline comment is not attachable), the inline comments are dropped and a
 * summary-only comment is posted instead, listing what could not be attached.
 */
export class GitHubReviewer implements Reviewer {
  constructor(private api: GhApi, private pr: number, private headSha: string) {}

  async postReview(r: ReviewPost): Promise<ReviewOutcome> {
    const marker = SUMMARY_MARKER(this.headSha);
    try {
      await this.api.createReview(
        this.pr,
        this.headSha,
        `${r.summary}\n\n${marker}`,
        r.comments.map((c) => ({ path: c.at.file, line: c.at.line, body: c.body })),
      );
      return { mode: "review", inline: r.comments.length, dropped: 0 };
    } catch (e) {
      if (httpStatus(e) !== 422 || r.comments.length === 0) throw e;
    }
    const list = r.comments.map((c) => `- \`${c.at.file}:${c.at.line}\`: ${c.body.split("\n")[0]?.slice(0, 160) ?? ""}`).join("\n");
    const body =
      `${r.summary}\n\n**Inline comments could not be attached to the diff (GitHub rejected them) and were dropped. Their headlines:**\n${list}\n\n${marker}`;
    await this.api.createIssueComment(this.pr, body);
    return { mode: "summary-only", inline: 0, dropped: r.comments.length };
  }
}
