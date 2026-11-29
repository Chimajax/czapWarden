export type FileClass = "solidity" | "risky" | "other";

const RISKY: RegExp[] = [
  /(^|\/)foundry\.toml$/,
  /(^|\/)remappings\.txt$/,
  /(^|\/)\.gitmodules$/,
  /(^|\/)(hardhat|truffle|brownie)[^/]*\.(js|ts|cjs|mjs|json|yaml)$/,
  /(^|\/)package\.json$/,
  /(^|\/)slither\.config\.json$/,
  /^\.github\/(workflows|actions)\//,
  /(^|\/)(Makefile|Dockerfile|docker-compose\.ya?ml)$/,
  /\.(sh|bash|ps1|bat)$/,
  /^(\.circleci|\.gitlab-ci\.yml|\.husky)(\/|$)/,
];

export function classify(path: string): FileClass {
  if (path.endsWith(".sol")) return "solidity";
  return RISKY.some((r) => r.test(path)) ? "risky" : "other";
}

/** A PR is worth reviewing if it touches Solidity or risky build/CI/dependency config. */
export function relevant(paths: string[]): { review: boolean; solidity: number; risky: number } {
  const c = paths.map(classify);
  const solidity = c.filter((x) => x === "solidity").length;
  const risky = c.filter((x) => x === "risky").length;
  return { review: solidity + risky > 0, solidity, risky };
}
