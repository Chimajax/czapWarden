/**
 * The ONLY commands that can ever run in the sandbox. Each is a fixed argv
 * template. No string from a PR (title, branch, file name, config) is ever
 * interpolated here; the only variable input is a validated integer.
 */
export type CommandId = "selftest-sleep" | "forge-test" | "slither";

export interface CommandSpec {
  argv: string[];
  /** Environment for the container. Forces ffi off etc. even if foundry.toml says otherwise. */
  env: Record<string, string>;
  /** Whether the PR checkout is copied in and mounted read-only at /src. */
  needsSource: boolean;
}

export const SRC_DIR = "/src"; // read-only checkout
export const WORK_DIR = "/work"; // tmpfs scratch: build output, caches

export function buildCommand(id: CommandId, opts: { seconds?: number } = {}): CommandSpec {
  switch (id) {
    case "selftest-sleep": {
      const s = opts.seconds ?? 60;
      if (!Number.isInteger(s) || s < 1 || s > 3600) throw new Error("selftest-sleep: seconds must be an integer 1..3600");
      return { argv: ["sleep", String(s)], env: {}, needsSource: false };
    }
    case "forge-test":
      // Foundry config precedence: environment variables override foundry.toml,
      // so a hostile `ffi = true` / fs_permissions in the PR cannot win.
      return {
        argv: ["forge", "test", "--root", SRC_DIR, "--offline"],
        env: {
          FOUNDRY_FFI: "false",
          FOUNDRY_OFFLINE: "true",
          FOUNDRY_FS_PERMISSIONS: "[]",
          FOUNDRY_OUT: `${WORK_DIR}/out`,
          FOUNDRY_CACHE_PATH: `${WORK_DIR}/cache`,
          FOUNDRY_AUTO_DETECT_SOLC: "false",
          NO_COLOR: "1",
        },
        needsSource: true,
      };
    case "slither":
      return { argv: ["slither", SRC_DIR, "--json", "-", "--disable-color"], env: { NO_COLOR: "1" }, needsSource: true };
    default: {
      const never: never = id;
      throw new Error(`command not whitelisted: ${String(never)}`);
    }
  }
}

export const isCommandId = (s: string): s is CommandId => s === "selftest-sleep" || s === "forge-test" || s === "slither";
