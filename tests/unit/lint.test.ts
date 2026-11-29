import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "node_modules" || n === "trap-pack") return [];
    return statSync(p).isDirectory() ? files(p) : /\.(ts|mts)$/.test(n) ? [p] : [];
  });

const norm = (f: string) => f.replace(/\\/g, "/");

/**
 * Safety error types must be recognised by a brand property, never `instanceof`:
 * under vitest on Windows one file can be loaded twice (c:/ vs C:/ module ids),
 * which makes `instanceof` silently false and turns a kill into a generic error.
 * Any class that extends Error in src/ is covered automatically.
 */
export function findInstanceofViolations(sources: { file: string; text: string }[]): string[] {
  const classes = new Set<string>();
  for (const s of sources.filter((x) => norm(x.file).startsWith("src/")))
    for (const m of s.text.matchAll(/class\s+(\w+)\s+extends\s+\w*Error\b/g)) classes.add(m[1]!);
  const out: string[] = [];
  for (const s of sources)
    s.text.split("\n").forEach((line, i) => {
      for (const c of classes) if (new RegExp(`instanceof\\s+${c}\\b`).test(line)) out.push(`${s.file}:${i + 1} instanceof ${c}`);
    });
  return out;
}

it("no error class defined in src/ is checked with instanceof", () => {
  const all = [...files("src"), ...files("tests")]
    .filter((f) => !norm(f).endsWith("tests/unit/lint.test.ts"))
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));
  expect(findInstanceofViolations(all)).toEqual([]);
});

it("the lint really catches a violation (and ignores the global Error)", () => {
  const def = { file: "src/x.ts", text: "export class BoomError extends Error {}" };
  expect(findInstanceofViolations([def, { file: "src/y.ts", text: "if (e instanceof BoomError) {}" }])).toHaveLength(1);
  expect(findInstanceofViolations([def, { file: "src/y.ts", text: "if (e instanceof Error) {}" }])).toEqual([]);
});
