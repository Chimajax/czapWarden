import { Octokit } from "@octokit/rest";

/**
 * The ENTIRE GitHub surface this program can use. Read PR data, list comments,
 * create comments. There is no approve / merge / push / delete / edit method
 * here, and none may be added (AGENT.md §6.3).
 */
export interface GhApi {
  /** `httpStatus` is the status of the last page fetched: recorded in the poll trace event. */
  listOpenPulls(): Promise<{ prs: { number: number; title: string; headSha: string }[]; httpStatus: number }>;
  getPull(n: number): Promise<{ title: string; body: string; headSha: string; author: string; createdAt?: string }>;
  listFiles(n: number): Promise<{ filename: string; status: string; patch?: string; previous?: string }[]>;
  /** Bodies of issue comments, review comments and review summaries, for already-reviewed marker detection. */
  listCommentBodies(n: number): Promise<string[]>;
  /**
   * ONE review: event is always COMMENT (never APPROVE / REQUEST_CHANGES), anchored with
   * line + side RIGHT at headSha. A 422 means at least one inline comment is invalid.
   */
  createReview(n: number, headSha: string, body: string, comments: { path: string; line: number; body: string }[]): Promise<void>;
  createIssueComment(n: number, body: string): Promise<void>;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason ?? new Error("aborted")); }, { once: true });
  });

const statusOf = (e: unknown): number | undefined => (e as { status?: number })?.status;

export interface RetryOptions {
  /** Retries AFTER the first attempt (so retries=3 means up to 4 attempts). */
  retries?: number;
  baseMs?: number;
  /** If this aborts (kill switch), stop immediately: never retry, never swallow. */
  stop?: AbortSignal;
  onRetry?: (info: { attempt: number; delayMs: number; message: string }) => void;
}

/**
 * Retry transient failures only: network errors, timeouts, 5xx, 429, rate-limit 403.
 * Backoff base*2^n (1s, 2s, 4s). Never retries other 4xx. When retries are
 * exhausted it THROWS a clear error; it never returns a made-up empty result.
 * Note: @octokit/request maps network failures and aborts to status 500.
 */
export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions = {}): Promise<T> {
  const retries = o.retries ?? 3;
  const baseMs = o.baseMs ?? 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (o.stop?.aborted) throw e;
      const s = statusOf(e);
      const msg = e instanceof Error ? e.message : String(e);
      const rate = s === 403 && /rate limit/i.test(msg);
      const transient = s === undefined || s >= 500 || s === 429 || rate;
      if (!transient) throw e;
      if (attempt > retries) {
        throw Object.assign(new Error(`GitHub request failed after ${attempt} attempts: ${msg}`), { cause: e, status: s });
      }
      const delayMs = baseMs * 2 ** (attempt - 1);
      o.onRetry?.({ attempt, delayMs, message: msg });
      await sleep(delayMs, o.stop);
    }
  }
}

export interface OctokitApiOptions {
  /** Per-request timeout. Octokit v10 ignores request.timeout, so we use AbortSignal.timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onRetry?: RetryOptions["onRetry"];
  retryBaseMs?: number;
  /** For tests / GitHub Enterprise. */
  baseUrl?: string;
}

export class OctokitApi implements GhApi {
  private o: Octokit;
  private owner: string;
  private repo: string;
  constructor(token: string, repoSlug: string, private opts: OctokitApiOptions = {}) {
    const [owner, repo, ...rest] = repoSlug.split("/");
    if (!owner || !repo || rest.length) throw new Error(`GITHUB_REPO must be "owner/repo", got "${repoSlug}"`);
    this.owner = owner;
    this.repo = repo;
    this.o = new Octokit({ auth: token, userAgent: "czapWarden", ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}) });
  }
  /** Fresh signal per attempt: the overall kill signal plus a per-request timeout. */
  private req() {
    const t = AbortSignal.timeout(this.opts.timeoutMs ?? 30_000);
    return { signal: this.opts.signal ? AbortSignal.any([this.opts.signal, t]) : t };
  }
  /**
   * Writes are NOT auto-retried: a timed-out POST may have landed, and a blind retry
   * would double-post. A failed write fails the run; the next poll re-reads comments
   * and the hidden markers de-duplicate (see GitHubReviewer).
   */
  private w<T>(fn: (request: { signal: AbortSignal }) => Promise<T>) {
    return fn(this.req());
  }
  private r<T>(fn: (request: { signal: AbortSignal }) => Promise<T>) {
    return withRetry(() => fn(this.req()), { stop: this.opts.signal, onRetry: this.opts.onRetry, baseMs: this.opts.retryBaseMs });
  }

  /**
   * Page-by-page GET with a timeout + retry on EVERY page. We do not use
   * octokit.paginate: it drops the `request` option, so neither the timeout nor
   * the kill signal would apply and a hanging server would hang us forever.
   */
  private async pages<T>(
    fetchPage: (page: number, request: { signal: AbortSignal }) => Promise<{ data: T[]; status: number }>,
    perPage: number,
    maxPages: number,
  ): Promise<{ items: T[]; status: number }> {
    const all: T[] = [];
    let status = 0;
    for (let page = 1; page <= maxPages; page++) {
      // The shape check is INSIDE the retried call: a flaky network/proxy can hand back a
      // non-JSON 200. That is treated as transient (502) and retried, never as "empty".
      const res = await this.r(async (request) => {
        const r = await fetchPage(page, request);
        if (!Array.isArray(r.data)) {
          throw Object.assign(new Error(`GitHub returned a non-list response (HTTP ${r.status}, ${typeof r.data})`), { status: 502 });
        }
        return r;
      });
      status = res.status;
      all.push(...res.data);
      if (res.data.length < perPage) break;
    }
    return { items: all, status };
  }

  async listOpenPulls() {
    const { items, status } = await this.pages(
      (page, request) => this.o.rest.pulls.list({ owner: this.owner, repo: this.repo, state: "open", per_page: 50, page, request }),
      50,
      4,
    );
    return { prs: items.map((p) => ({ number: p.number, title: p.title, headSha: p.head.sha })), httpStatus: status };
  }
  async getPull(n: number) {
    const { data } = await this.r((request) => this.o.rest.pulls.get({ owner: this.owner, repo: this.repo, pull_number: n, request }));
    return { title: data.title, body: data.body ?? "", headSha: data.head.sha, author: data.user?.login ?? "", createdAt: data.created_at };
  }
  async listFiles(n: number) {
    const { items } = await this.pages(
      (page, request) => this.o.rest.pulls.listFiles({ owner: this.owner, repo: this.repo, pull_number: n, per_page: 100, page, request }),
      100,
      3,
    );
    return items.map((f) => ({ filename: f.filename, status: f.status, patch: f.patch, previous: f.previous_filename }));
  }
  async listCommentBodies(n: number) {
    const base = { owner: this.owner, repo: this.repo, per_page: 100 };
    const issue = await this.pages((page, request) => this.o.rest.issues.listComments({ ...base, issue_number: n, page, request }), 100, 10);
    const review = await this.pages((page, request) => this.o.rest.pulls.listReviewComments({ ...base, pull_number: n, page, request }), 100, 10);
    const reviews = await this.pages((page, request) => this.o.rest.pulls.listReviews({ ...base, pull_number: n, page, request }), 100, 10);
    return [...issue.items, ...review.items, ...reviews.items].map((c) => c.body ?? "");
  }
  async createReview(n: number, headSha: string, body: string, comments: { path: string; line: number; body: string }[]) {
    await this.w((request) =>
      this.o.rest.pulls.createReview({
        owner: this.owner, repo: this.repo, pull_number: n, commit_id: headSha, body,
        event: "COMMENT",
        comments: comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT" as const, body: c.body })),
        request,
      }),
    );
  }
  async createIssueComment(n: number, body: string) {
    await this.w((request) => this.o.rest.issues.createComment({ owner: this.owner, repo: this.repo, issue_number: n, body, request }));
  }
}

export const httpStatus = statusOf;
