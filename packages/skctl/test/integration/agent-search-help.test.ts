/**
 * Accuracy contract for the agent search help text. Help text is not a
 * cross-version protocol surface — the parent `agent --help` listing allows
 * exactly the read and search rows to differ — but this command's own help
 * must describe what the implementation actually does, because agents read
 * it to decide whether References need `--recursive` and whether standalone
 * entries participate:
 *
 * - default search does not traverse References;
 * - `--recursive` traverses them;
 * - standalone Skill entries are part of the searched set.
 *
 * Real piped subprocesses against the real CLI entry — no injected API.
 */

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

async function cli(args: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "skctl-searchhelp-"));
  try {
    const child = Bun.spawn([process.execPath, cliEntry, ...args], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(root, "home"),
        XDG_CONFIG_HOME: join(root, "xdg-config"),
        XDG_STATE_HOME: join(root, "xdg-state"),
        XDG_CACHE_HOME: join(root, "xdg-cache"),
        SKCTL_STATE_DIR: join(root, "state"),
        SKCTL_SOURCE_CACHE_DIR: join(root, "source-cache"),
        TERM: "dumb",
        NO_COLOR: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.serial(
  "agent search --help states that References need --recursive and that standalone entries are searched",
  async () => {
    const result = await cli(["agent", "search", "--help"]);
    expect(result.exitCode).toBe(0);
    // The help must make the traversal semantics discoverable in both
    // directions: the default does not follow Reference entries — the
    // implementation description must say so, not merely imply it — and the
    // flag that does follow them is named. `--recursive` always appears as
    // the option row, so the first two assertions pin the default-direction
    // sentence and the option together.
    expect(result.stdout).toMatch(
      /not\s+travers|without\s+travers|do\s+not\s+follow|does\s+not\s+follow/i,
    );
    expect(result.stdout).toContain("--recursive");
    expect(result.stdout).toMatch(/reference/i);
    // Standalone entries are part of the searched set: an agent that never
    // reads the root preamble must still learn it here.
    expect(result.stdout).toMatch(/standalone/i);
  },
  20000,
);
