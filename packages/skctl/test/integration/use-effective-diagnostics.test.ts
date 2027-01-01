/**
 * `use list --effective` must surface workspace diagnostics: text mode writes
 * each message and file to stderr with escapeDisplay, --json carries the raw
 * structure, stdout rows stay unchanged. Assertions compare exact messages,
 * so a drift in the real diagnostic wording fails the test on purpose.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

const guideText = "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n";
const extraText = "---\nname: extra\ndescription: Extra\n---\n\nExtra body.\n";
const otherText = "---\nname: other\ndescription: Other\n---\n\nOther body.\n";

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  for (const [name, text] of [
    ["guide", guideText],
    ["extra", extraText],
    ["other", otherText],
  ] as const) {
    const skill = join(project, "skills", name);
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), text);
  }
  await writeFile(
    join(project, "skctl.jsonc"),
    `${JSON.stringify({
      sources: { team: { kind: "local", path: "./skills", root: "" } },
      collections: {
        opencli: {
          description: "Browser automation",
          members: { guide: { source: "team", path: "guide" } },
        },
      },
    })}\n`,
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    SKCTL_STATE_DIR: join(root, "state"),
    SKCTL_SOURCE_CACHE_DIR: join(root, "source-cache"),
    TERM: "dumb",
    NO_COLOR: "1",
  };
  return { root, project, env, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function cli(f: Fixture, args: readonly string[]) {
  const child = Bun.spawn([process.execPath, cliEntry, "--project", f.project, ...args], {
    cwd: f.project,
    env: f.env,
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
}

async function install(f: Fixture, name: string) {
  const result = await cli(f, ["install", "team", name]);
  if (result.exitCode !== 0)
    throw new Error(
      `fixture install of ${name} failed: rc=${result.exitCode} stderr=${result.stderr}`,
    );
}

const projectAgentFile = (f: Fixture) => join(f.project, "skctl.agent.jsonc");
const localAgentFile = (f: Fixture) => join(f.project, "skctl.agent.local.jsonc");

/**
 * Exact diagnostic messages as capture.ts composes them, parameterized by
 * the fixture's real file paths. Drift in the product wording turns these
 * red on purpose: the test is a contract, not a fuzzy match.
 */
function expectedMessages(f: Fixture) {
  const local = localAgentFile(f);
  const project = projectAgentFile(f);
  return {
    conflict: `Skill entry "shared" is registered for conflicting targets: the effective target team/other comes from ${project}, and the conflicting registration in ${local} is ignored entirely.`,
    orphan: `Skill entry "ghost" in ${local} cannot be resolved: the target is not installed`,
    orphanedSettings: `Collection "opencli" has disclosure settings without a Use declaration at project scope in ${project}`,
  };
}

/**
 * Builds the four covered diagnostic scenarios in one fixture:
 * - project scope registers :review→guide (healthy) and :shared→other;
 *   local scope registers :shared→guide, so the outer project registration
 *   wins and the local one conflicts. `other` stays installed forever, so
 *   the winning registration always resolves and :review stays listable.
 * - :ghost targets team/extra inside the local file; extra is uninstalled
 *   BEFORE the local file exists, so nothing registered ever depends on it
 *   and the uninstall is not refused — afterwards :ghost cannot resolve.
 * - opencli's disclosure settings are written by hand into the project
 *   settings file after its Use declaration is cleanly revoked: revocation
 *   deletes the settings in the same write by design, so the orphaned
 *   scenario is only representable as a handwritten file state.
 * - the GLOBAL settings file is corrupted into invalid JSONC whose trailing
 *   garbage carries a raw BEL control byte, covering both the invalid-file
 *   scenario and the escapeDisplay terminal surface. The global file is
 *   chosen so the corruption never destroys the project and local
 *   registrations the other scenarios depend on.
 */
async function buildDiagnosticFixture(f: Fixture) {
  await install(f, "guide");
  await install(f, "extra");
  await install(f, "other");
  for (const args of [
    ["use", "add", "--skill", "team", "guide", "--as", "review"],
    ["use", "add", "--skill", "team", "other", "--as", "shared"],
    ["use", "add", "opencli", "--disclose", "body"],
  ] as const) {
    const added = await cli(f, [...args]);
    if (added.exitCode !== 0)
      throw new Error(
        `fixture seed failed at ${JSON.stringify(args)}: rc=${added.exitCode} stderr=${added.stderr}`,
      );
  }
  // Revoking the declaration revokes the settings in the same write — a
  // clean state. The orphaned-settings scenario is then written by hand:
  // the settings exist without any Use declaration for opencli.
  const removed = await cli(f, ["use", "remove", "opencli"]);
  if (removed.exitCode !== 0)
    throw new Error(`fixture use remove failed: rc=${removed.exitCode} stderr=${removed.stderr}`);
  const projectText = await readFile(projectAgentFile(f), "utf8");
  const parsed = JSON.parse(projectText) as Record<string, unknown>;
  parsed["collections"] = { opencli: { disclose: "body" } };
  await writeFile(projectAgentFile(f), `${JSON.stringify(parsed, null, 2)}\n`);
  // extra is uninstalled while nothing depends on it: the two registered
  // entries target guide and other, and opencli's members name guide only.
  const uninstalled = await cli(f, ["uninstall", "team", "extra"]);
  if (uninstalled.exitCode !== 0)
    throw new Error(
      `fixture uninstall failed: rc=${uninstalled.exitCode} stderr=${uninstalled.stderr}`,
    );
  // Cross-scope conflict plus an unresolvable entry, written by hand: the
  // scenarios under test are file states, not CLI-reachable states.
  await writeFile(
    localAgentFile(f),
    `${JSON.stringify(
      {
        skills: {
          shared: { source: "team", path: "guide" },
          ghost: { source: "team", path: "extra" },
        },
      },
      null,
      2,
    )}\n`,
  );
  // Invalid settings file: the GLOBAL settings file is corrupted with
  // trailing garbage, breaking JSONC decoding without touching any of the
  // project or local registrations the other scenarios depend on. The
  // garbage carries a raw BEL control byte, so any diagnostic surface that
  // quotes the offending content must escape it before reaching the terminal.
  const globalAgentFile = join(f.env.XDG_CONFIG_HOME!, "skctl", "agent.jsonc");
  await mkdir(join(f.env.XDG_CONFIG_HOME!, "skctl"), { recursive: true });
  await writeFile(globalAgentFile, '{"collections":{}} garbage\u0007\n');
}

test.serial(
  "use list --effective --json carries the raw diagnostics structure next to the rows, exit 0",
  async () => {
    const f = await fixture("skctl-effdiag-json-");
    try {
      await buildDiagnosticFixture(f);
      const messages = expectedMessages(f);
      const result = await cli(f, ["use", "list", "--effective", "--json"]);
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout) as {
        rows: unknown[];
        diagnostics?: {
          code: string;
          severity: string;
          message: string;
          location?: { file: string; pointer?: string };
          related?: { message: string; file?: string }[];
        }[];
      };
      // Rows still exist with the resolvable entries.
      expect(Array.isArray(parsed.rows)).toBe(true);
      // The raw diagnostics structure is present and names every scenario.
      expect(Array.isArray(parsed.diagnostics)).toBe(true);
      const diagnostics = parsed.diagnostics!;
      expect(diagnostics.length).toBeGreaterThanOrEqual(4);
      // Exact message and file comparisons, one per scenario.
      const conflict = diagnostics.find((item) => item.message === messages.conflict);
      expect(conflict).toBeDefined();
      expect(conflict!.severity).toBe("warning");
      expect(conflict!.location?.file).toBe(projectAgentFile(f));
      expect(conflict!.related?.some((item) => item.file === localAgentFile(f))).toBe(true);
      const orphan = diagnostics.find((item) => item.message === messages.orphan);
      expect(orphan).toBeDefined();
      expect(orphan!.location?.file).toBe(localAgentFile(f));
      const orphanedSettings = diagnostics.find(
        (item) => item.message === messages.orphanedSettings,
      );
      expect(orphanedSettings).toBeDefined();
      expect(orphanedSettings!.location?.file).toBe(projectAgentFile(f));
      // Invalid settings file: the exact decoder message is the parser's own,
      // so the attribution and the invalid-code shape are what is compared.
      const invalid = diagnostics.find((item) =>
        item.location?.file.includes(join("xdg-config", "skctl", "agent.jsonc")),
      );
      expect(invalid).toBeDefined();
      expect(invalid!.severity).toBe("warning");
      expect(typeof invalid!.message).toBe("string");
      expect(invalid!.message.length).toBeGreaterThan(0);
      // Every diagnostic carries the structural fields of the raw shape:
      // code, severity, message — unprocessed, not re-rendered prose.
      for (const diagnostic of diagnostics) {
        expect(typeof diagnostic.code).toBe("string");
        expect(["info", "warning"]).toContain(diagnostic.severity);
        expect(typeof diagnostic.message).toBe("string");
      }
    } finally {
      await f.cleanup();
    }
  },
  30000,
);

test.serial(
  "use list --effective text mode writes every diagnostic message and file to stderr with escapeDisplay, stdout rows unchanged, exit 0",
  async () => {
    const f = await fixture("skctl-effdiag-text-");
    try {
      await buildDiagnosticFixture(f);
      const messages = expectedMessages(f);
      const result = await cli(f, ["use", "list", "--effective"]);
      expect(result.exitCode).toBe(0);
      // Stdout keeps its row lines: the resolvable healthy entry is still listed.
      expect(result.stdout).toContain(":review");
      // Every scenario's exact message reaches stderr verbatim.
      expect(result.stderr).toContain(messages.conflict);
      expect(result.stderr).toContain(messages.orphan);
      expect(result.stderr).toContain(messages.orphanedSettings);
      // File attribution reaches stderr: the losing registration file and
      // the corrupted global settings file are both named.
      expect(result.stderr).toContain(localAgentFile(f));
      expect(result.stderr).toContain(join("xdg-config", "skctl", "agent.jsonc"));
      // escapeDisplay: no raw control character reaches the terminal in
      // stderr — the fixture's BEL must be escaped, never raw. Newlines and
      // tabs are legitimate formatting, so they are stripped before the
      // control-category check, which then covers exactly the remaining
      // control characters (\x00-\x08, \x0b-\x1f, \x7f and beyond).
      expect(result.stderr.replace(/[\n\t]/g, "")).not.toMatch(/\p{Cc}/u);
      expect(result.stderr).not.toContain("\u0007");
    } finally {
      await f.cleanup();
    }
  },
  30000,
);

test.serial(
  "use list --effective text mode keeps stdout free of diagnostic prose — reporting goes to stderr only",
  async () => {
    const f = await fixture("skctl-effdiag-rows-");
    try {
      await install(f, "guide");
      const registered = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(registered.exitCode).toBe(0);
      const clean = await cli(f, ["use", "list", "--effective"]);
      expect({ exitCode: clean.exitCode, stderr: clean.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // Orphan the entry without touching anything else: point the
      // registration's target at a Skill that was never installed.
      const text = await readFile(projectAgentFile(f), "utf8");
      await writeFile(projectAgentFile(f), text.replace('"guide"', '"never-installed"'));
      const dirty = await cli(f, ["use", "list", "--effective"]);
      expect(dirty.exitCode).toBe(0);
      // The exact orphan message reaches stderr; stdout stays a pure
      // listing — no warning prose, no orphan wording is interleaved into it.
      const orphanMessage = `Skill entry "review" in ${projectAgentFile(f)} cannot be resolved: the target is not installed`;
      expect(dirty.stderr).toContain(orphanMessage);
      expect(dirty.stdout).not.toMatch(/warning|orphan|resolv/i);
    } finally {
      await f.cleanup();
    }
  },
  30000,
);

test.serial(
  "use list --effective on a healthy workspace writes nothing to stderr in either mode",
  async () => {
    const f = await fixture("skctl-effdiag-clean-");
    try {
      await install(f, "guide");
      const registered = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(registered.exitCode).toBe(0);
      const text = await cli(f, ["use", "list", "--effective"]);
      expect({ exitCode: text.exitCode, stderr: text.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(text.stdout).toContain(":review");
      const json = await cli(f, ["use", "list", "--effective", "--json"]);
      expect(json.exitCode).toBe(0);
      const parsed = JSON.parse(json.stdout) as { rows: unknown[]; diagnostics?: unknown[] };
      expect(Array.isArray(parsed.rows)).toBe(true);
      // A clean workspace carries no diagnostics: the key is present as the
      // empty structure, never populated with phantom entries.
      expect(parsed.diagnostics).toEqual([]);
    } finally {
      await f.cleanup();
    }
  },
  30000,
);
