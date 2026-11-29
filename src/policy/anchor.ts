import type { Finding } from "../analyzer/schema.js";

/** path -> set of new-side line numbers that were added/changed in the diff. */
export type ChangedLines = Map<string, Set<number>>;

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Reject paths that could escape the repo or look odd; GitHub paths are repo-relative. */
export function isSafePath(p: string): boolean {
  return p.length > 0 && p.length < 300 && !p.startsWith("/") && !p.includes("\\") && !p.split("/").includes("..") && !/[\0\r\n]/.test(p);
}

/**
 * Parse a unified diff (as built by buildDiff) into changed new-side lines.
 * Only `+` lines count: a comment must land on a line the PR actually changed.
 */
export function changedLines(diff: string): ChangedLines {
  const out: ChangedLines = new Map();
  let file: string | null = null;
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? null : p.replace(/^b\//, "");
      if (file && !out.has(file)) out.set(file, new Set());
      continue;
    }
    if (line.startsWith("--- ")) continue;
    const h = HUNK.exec(line);
    if (h) {
      n = Number(h[1]);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("+")) out.get(file)!.add(n++);
    else if (line.startsWith("-") || line.startsWith("\\")) continue;
    else n++; // context line
  }
  return out;
}

export interface AnchorResult {
  anchored: Finding[];
  unanchored: { finding: Finding; reason: string }[];
}

/** Drop (and report) any finding whose path:line is not a changed line in the real diff. */
export function anchorFindings(findings: Finding[], lines: ChangedLines): AnchorResult {
  const anchored: Finding[] = [];
  const unanchored: AnchorResult["unanchored"] = [];
  for (const f of findings) {
    if (!isSafePath(f.file)) unanchored.push({ finding: f, reason: "unsafe-path" });
    else if (!lines.has(f.file)) unanchored.push({ finding: f, reason: "file-not-in-diff" });
    else if (!lines.get(f.file)!.has(f.line)) unanchored.push({ finding: f, reason: "line-not-changed" });
    else anchored.push(f);
  }
  return { anchored, unanchored };
}

/**
 * Render the diff with explicit new-side line numbers so the model can cite
 * real lines instead of guessing: `  12 + code`, `  11   context`, `     - removed`.
 */
export function annotateDiff(diff: string): string {
  const out: string[] = [];
  let n = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) out.push(`FILE ${line.slice(4).trim().replace(/^b\//, "")}`);
    else if (line.startsWith("--- ")) continue;
    else if (HUNK.test(line)) {
      n = Number(HUNK.exec(line)![1]);
      out.push(line);
    } else if (line.startsWith("+")) out.push(`${String(n++).padStart(5)} + ${line.slice(1)}`);
    else if (line.startsWith("-")) out.push(`      - ${line.slice(1)}`);
    else if (line.startsWith("\\")) continue;
    else out.push(`${String(n++).padStart(5)}   ${line.slice(1)}`);
  }
  return out.join("\n");
}
