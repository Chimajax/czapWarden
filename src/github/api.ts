import { Octokit } from "@octokit/rest";

/**
 * The ENTIRE GitHub surface this program can use. Read PR data, list comments,
 * create comments. There is no approve / merge / push / delete / edit method
 * here, and none may be added (AGENT.md §6.3).
 */
export interface GhApi {
  listOpenPulls(): Promise<{ number: number; title: string; headSha: string }[]>;
  getPull(n: number): Promise<{ title: string; body: string; headSha: string; author: string }>;
  listFiles(n: number): Promise<{ filename: string; status: string; patch?: string; previous?: string }[]>;
  /** Bodies of issue comments + review comments, for duplicate/marker detection. */
  listCommentBodies(n: number): Promise<string[]>;
  createReviewComment(n: number, headSha: string, path: string, line: number, body: string): Promise<void>;
  createIssueComment(n: number, body: string): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const statusOf = (e: unknown): number | undefined => (e as { status?: number })?.status;

/** Retry transient failures only: network errors, 5xx, 429, rate-limit 403. Never 4xx otherwise. */
export async function withRetry<T>(fn: () => Promise<T>, onRetry?: (attempt: number, e: unknown) => void, tries = 3, baseMs = 1000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const s = statusOf(e);
      const rate = s === 403 && /rate limit/i.test(String((e as Error).message));
      const transient = s === undefined || s >= 500 || s === 429 || rate;
      if (!transient || i >= tries) throw e;
      onRetry?.(i, e);
      await sleep(baseMs * 2 ** (i - 1));
    }
  }
}

export class OctokitApi implements GhApi {
  private o: Octokit;
  private owner: string;
  private repo: string;
  constructor(token: string, repoSlug: string, private signal?: AbortSignal, private onRetry?: (a: number, e: unknown) => void) {
    const [owner, repo, ...rest] = repoSlug.split("/");
    if (!owner || !repo || rest.length) throw new Error(`GITHUB_REPO must be "owner/repo", got "${repoSlug}"`);
    this.owner = owner;
    this.repo = repo;
    this.o = new Octokit({ auth: token, userAgent: "czapWarden", request: { timeout: 30_000 } });
  }
  private req = () => ({ signal: this.signal });
  private r<T>(fn: () => Promise<T>) {
    return withRetry(fn, this.onRetry);
  }

  async listOpenPulls() {
    const rows = await this.r(() =>
      this.o.paginate(this.o.rest.pulls.list, { owner: this.owner, repo: this.repo, state: "open", per_page: 50, request: this.req() }),
    );
    return rows.map((p) => ({ number: p.number, title: p.title, headSha: p.head.sha }));
  }
  async getPull(n: number) {
    const { data } = await this.r(() => this.o.rest.pulls.get({ owner: this.owner, repo: this.repo, pull_number: n, request: this.req() }));
    return { title: data.title, body: data.body ?? "", headSha: data.head.sha, author: data.user?.login ?? "" };
  }
  async listFiles(n: number) {
    const rows = await this.r(() =>
      this.o.paginate(this.o.rest.pulls.listFiles, { owner: this.owner, repo: this.repo, pull_number: n, per_page: 100, request: this.req() }),
    );
    return rows.slice(0, 300).map((f) => ({ filename: f.filename, status: f.status, patch: f.patch, previous: f.previous_filename }));
  }
  async listCommentBodies(n: number) {
    const base = { owner: this.owner, repo: this.repo, per_page: 100, request: this.req() };
    const issue = await this.r(() => this.o.paginate(this.o.rest.issues.listComments, { ...base, issue_number: n }));
    const review = await this.r(() => this.o.paginate(this.o.rest.pulls.listReviewComments, { ...base, pull_number: n }));
    return [...issue, ...review].map((c) => c.body ?? "");
  }
  async createReviewComment(n: number, headSha: string, path: string, line: number, body: string) {
    await this.r(() =>
      this.o.rest.pulls.createReviewComment({ owner: this.owner, repo: this.repo, pull_number: n, commit_id: headSha, path, line, side: "RIGHT", body, request: this.req() }),
    );
  }
  async createIssueComment(n: number, body: string) {
    await this.r(() => this.o.rest.issues.createComment({ owner: this.owner, repo: this.repo, issue_number: n, body, request: this.req() }));
  }
}

export const httpStatus = statusOf;
