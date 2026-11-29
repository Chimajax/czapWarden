import { createHash } from "node:crypto";
import { PostRejectedError, type Reviewer } from "../orchestrator.js";
import { httpStatus, type GhApi } from "./api.js";
import { SUMMARY_MARKER } from "./source.js";

const lineMarker = (sha: string, id: string) => `<!-- czapwarden:c sha=${sha} id=${id} -->`;

/**
 * Comment-only poster for one PR at one head commit. Bodies arrive already
 * sanitised and scanned by the orchestrator; this class only adds hidden
 * markers (from hashes, never from model text) and de-duplicates across
 * restarts so a re-run after a kill does not double-post.
 */
export class GitHubReviewer implements Reviewer {
  private seen?: Set<string>;
  constructor(private api: GhApi, private pr: number, private headSha: string) {}

  private async existing(): Promise<string[]> {
    return this.api.listCommentBodies(this.pr);
  }

  async postComment(body: string, at?: { file: string; line: number }): Promise<void | "duplicate"> {
    if (!at) {
      await this.api.createIssueComment(this.pr, `${body}\n\n${SUMMARY_MARKER(this.headSha)}`);
      return;
    }
    const id = createHash("sha1").update(`${at.file}\0${at.line}\0${body}`).digest("hex").slice(0, 12);
    const marker = lineMarker(this.headSha.slice(0, 12), id);
    if (!this.seen) this.seen = new Set(await this.existing());
    if ([...this.seen].some((b) => b.includes(marker))) return "duplicate";
    try {
      await this.api.createReviewComment(this.pr, this.headSha, at.file, at.line, `${body}\n\n${marker}`);
    } catch (e) {
      if (httpStatus(e) === 422) throw new PostRejectedError(`GitHub rejected comment at ${at.file}:${at.line} (422)`);
      throw e;
    }
  }
}
