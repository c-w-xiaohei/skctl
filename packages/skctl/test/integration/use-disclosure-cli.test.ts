/**
 * Behavioral tests for the use-management CLI surface: disclose/description
 * options, standalone skill registration, alias removal, effective listing
 * and removal blockers that name the registering files.
 *
 * Everything drives real piped subprocesses against real isolated
 * environments — no injected API, no fake TTY. Legacy surfaces locked in
 * passing: `use list --json` keeps its exact scope/collections shape.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "jsonc-parser";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

const guideText = "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n";

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  await mkdir(join(project, "skills", "guide"), { recursive: true });
  await writeFile(join(project, "skills", "guide", "SKILL.md"), guideText);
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

/** Installs guide and fails the fixture loudly when the install breaks. */
async function installGuide(f: Fixture) {
  const result = await cli(f, ["install", "team", "guide"]);
  if (result.exitCode !== 0)
    throw new Error(`fixture install failed: rc=${result.exitCode} stderr=${result.stderr}`);
}

const agentFile = (f: Fixture) => join(f.project, "skctl.agent.jsonc");

async function agentEntries(f: Fixture): Promise<{
  collections?: Record<string, { disclose?: string; description?: string }>;
  skills?: Record<
    string,
    { source: string; path: string; description?: string; disclose?: string }
  >;
}> {
  return parse(await readFile(agentFile(f), "utf8")) as never;
}

test.serial(
  "use add --disclose body records the disclosure setting for the collection entry",
  async () => {
    const f = await fixture("skctl-usecli-disclose-");
    try {
      await installGuide(f);
      const result = await cli(f, ["use", "add", "opencli", "--disclose", "body"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // The setting lands in the project-scope auxiliary file, keyed by the
      // collection — never in the main config, which legacy versions must keep reading.
      const entries = await agentEntries(f);
      expect(entries.collections?.opencli?.disclose).toBe("body");
      const main = parse(await readFile(join(f.project, "skctl.jsonc"), "utf8")) as {
        use?: string[];
      };
      expect(main.use).toEqual(["opencli"]);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --description overrides only this entry's description",
  async () => {
    const f = await fixture("skctl-usecli-description-");
    try {
      await installGuide(f);
      const result = await cli(f, [
        "use",
        "add",
        "opencli",
        "--description",
        "Browser automation for this project",
      ]);
      expect(result.exitCode).toBe(0);
      const entries = await agentEntries(f);
      expect(entries.collections?.opencli?.description).toBe("Browser automation for this project");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill resolves the installed target and stores source/path under the alias",
  async () => {
    const f = await fixture("skctl-usecli-skill-");
    try {
      await installGuide(f);
      const result = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // Resolution happens before the write: the stored value is the exact
      // installed {source, path}, never a guess by name.
      const entries = await agentEntries(f);
      expect(entries.skills?.review).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add with a member address registers the validated installed target as a standalone entry",
  async () => {
    const f = await fixture("skctl-usecli-member-");
    try {
      await installGuide(f);
      // Positive case: the exact member resolves to its unique installed
      // target and the registration stores {source, path} under the entry name.
      const added = await cli(f, ["use", "add", "opencli:guide"]);
      expect({ exitCode: added.exitCode, stderr: added.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const entries = await agentEntries(f);
      expect(entries.skills?.guide).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add with an invalid member address fails before writing anything",
  async () => {
    const f = await fixture("skctl-usecli-member-missing-");
    try {
      await installGuide(f);
      const missing = await cli(f, ["use", "add", "opencli:absent"]);
      expect(missing.exitCode).not.toBe(0);
      expect(await Bun.file(agentFile(f)).exists()).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use remove :alias retracts the standalone entry and its settings",
  async () => {
    const f = await fixture("skctl-usecli-remove-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      const removed = await cli(f, ["use", "remove", ":review"]);
      expect({ exitCode: removed.exitCode, stderr: removed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const entries = await agentEntries(f);
      expect(entries.skills?.review).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use list --effective shows the final address, requested and effective disclosure with their sources",
  async () => {
    const f = await fixture("skctl-usecli-effective-");
    try {
      await installGuide(f);
      const added = await cli(f, [
        "use",
        "add",
        "--skill",
        "team",
        "guide",
        "--as",
        "review",
        "--disclose",
        "body",
      ]);
      expect(added.exitCode).toBe(0);
      const result = await cli(f, ["use", "list", "--effective"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // The standalone entry appears under its final address.
      expect(result.stdout).toContain(":review");
      // Requested disclosure is body; without a grant the effective level
      // cannot be body — both levels must be distinguishable in the output,
      // not merged into one word.
      expect(result.stdout).toMatch(/body/);
      expect(result.stdout).toMatch(/description|unconfirmed|pending/);
      // The origin of the setting is visible: which file asked for it.
      expect(result.stdout).toMatch(/skctl\.agent\.jsonc|project/);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use list --json keeps its exact legacy shape",
  async () => {
    const f = await fixture("skctl-usecli-json-");
    try {
      // The collection must be complete: its member is installed before the
      // declaration, or use add measures a fixture gap rather than the command.
      await installGuide(f);
      const added = await cli(f, ["use", "add", "opencli"]);
      expect(added.exitCode).toBe(0);
      const result = await cli(f, ["use", "list", "--scope", "project", "--json"]);
      expect(result.exitCode).toBe(0);
      // Legacy contract: exactly scope and collections, nothing more.
      expect(JSON.parse(result.stdout)).toEqual({ scope: "project", collections: ["opencli"] });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "uninstall of a standalone-used skill is refused with the entry address and its registering file",
  async () => {
    const f = await fixture("skctl-usecli-blocker-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      const result = await cli(f, ["uninstall", "team", "guide"]);
      expect(result.exitCode).not.toBe(0);
      // The refusal is locatable evidence: the entry's address and every file
      // registering it must be readable in the message.
      expect(result.stderr).toContain(":review");
      expect(result.stderr).toContain("skctl.agent.jsonc");
      expect(result.stdout).toBe("");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "source removal of a standalone-used skill is refused with the entry address and its registering file",
  async () => {
    const f = await fixture("skctl-usecli-srcblocker-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      const result = await cli(f, ["source", "remove", "team"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(":review");
      expect(result.stderr).toContain("skctl.agent.jsonc");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

// ---------------------------------------------------------------------------
// The cases above cover one standalone entry each. These cover the composed
// messages — source
// removal blocked by installed content PLUS several independent standalone
// entries at once, and uninstall blocked by direct Membership AND standalone
// entries together.
// ---------------------------------------------------------------------------

test.serial(
  "source removal of installed content plus several independent standalone entries names every dependent entry",
  async () => {
    const f = await fixture("skctl-usecli-srcblocker-multi-");
    try {
      await installGuide(f);
      // Two independent standalone entries target the same installed skill.
      // Different aliases are required: the alias key is unique per target,
      // so a repeated alias would be one entry with two registering files,
      // not two independent entries.
      for (const alias of ["review", "check"]) {
        const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", alias]);
        expect(added.exitCode).toBe(0);
      }
      const result = await cli(f, ["source", "remove", "team"]);
      expect(result.exitCode).not.toBe(0);
      // Installed content blocks the removal independently of the entries.
      expect(result.stderr).toMatch(/installed content/i);
      // Every independent entry is named in the same refusal — a message
      // naming only the first would send the user into a second surprise.
      expect(result.stderr).toContain(":review");
      expect(result.stderr).toContain(":check");
      expect(result.stderr).toContain("skctl.agent.jsonc");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "uninstall refused by direct Membership and standalone entries at once names both dependency kinds in one message",
  async () => {
    const f = await fixture("skctl-usecli-blocker-mixed-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      // The fixture collection opencli declares guide as a direct member, so
      // the uninstall is blocked by direct Membership AND by the standalone
      // registration simultaneously — one message must name both kinds, or
      // clearing the mentioned one lands the user on a hidden second refusal.
      const result = await cli(f, ["uninstall", "team", "guide"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/Membership/);
      expect(result.stderr).toContain(":review");
      expect(result.stderr).toContain("skctl.agent.jsonc");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

// ---------------------------------------------------------------------------
// Argument-validation discipline: a misused combination fails before any
// write, with zero files created or changed (item 1 of the plan scope).
// ---------------------------------------------------------------------------

/** Byte evidence that a refused invocation wrote nothing anywhere. */
async function expectZeroWrite(
  f: Fixture,
  before: {
    readonly main: string;
    readonly agent: string | undefined;
    readonly local: string | undefined;
  },
) {
  expect(await readFile(join(f.project, "skctl.jsonc"), "utf8")).toBe(before.main);
  expect(await readFile(agentFile(f), "utf8").catch(() => undefined)).toBe(before.agent);
  expect(
    await readFile(join(f.project, "skctl.agent.local.jsonc"), "utf8").catch(() => undefined),
  ).toBe(before.local);
}

async function snapshotConfig(f: Fixture) {
  return {
    main: await readFile(join(f.project, "skctl.jsonc"), "utf8"),
    agent: await readFile(agentFile(f), "utf8").catch(() => undefined),
    local: await readFile(join(f.project, "skctl.agent.local.jsonc"), "utf8").catch(
      () => undefined,
    ),
  };
}

test.serial(
  "use add --as without --skill fails before writing anything",
  async () => {
    // `--as` only has meaning for a standalone registration. Silently
    // ignoring it would add a collection the user named differently than
    // they believe — misuse is an error, never a quiet fallback.
    const f = await fixture("skctl-usecli-as-without-skill-");
    try {
      await installGuide(f);
      const before = await snapshotConfig(f);
      const result = await cli(f, ["use", "add", "opencli", "--as", "foo"]);
      expect(result.exitCode).not.toBe(0);
      await expectZeroWrite(f, before);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill requires exactly source and path: one value or three values both fail before writing",
  async () => {
    // Variadic greed is a silent-corruption surface: one value cannot
    // resolve to a target at all, and three values would drop a path
    // segment the user wrote. Neither is a guessable target — misuse is an
    // error with zero writes.
    const f = await fixture("skctl-usecli-skill-arity-");
    try {
      await installGuide(f);
      const before = await snapshotConfig(f);
      for (const args of [
        ["use", "add", "--skill", "team"],
        ["use", "add", "--skill", "team", "guide", "extra"],
      ]) {
        const result = await cli(f, args);
        expect(result.exitCode).not.toBe(0);
      }
      await expectZeroWrite(f, before);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add combining a positional target with --skill fails before writing anything",
  async () => {
    // Two targets in one invocation is ambiguous: the collection name and
    // the standalone registration cannot both be the object of one add.
    const f = await fixture("skctl-usecli-positional-skill-");
    try {
      await installGuide(f);
      const before = await snapshotConfig(f);
      const result = await cli(f, ["use", "add", "opencli", "--skill", "team", "guide"]);
      expect(result.exitCode).not.toBe(0);
      await expectZeroWrite(f, before);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use list --effective conflicts with every scope selector and fails before doing anything",
  async () => {
    // --effective composes the merged view across all scopes: a scope
    // selector against it is a contradiction, not a filter. Accepting it
    // silently would show rows the user believes are one scope's.
    const f = await fixture("skctl-usecli-effective-scope-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      for (const scopeFlag of [
        ["--scope", "project"],
        ["--level", "global"],
        ["-g"],
        ["-p"],
        ["-l"],
      ]) {
        const result = await cli(f, ["use", "list", "--effective", ...scopeFlag]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stdout).toBe("");
      }
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use list --effective --json emits structured rows without any body bytes",
  async () => {
    // The machine-readable form of the effective listing: a JSON document
    // whose rows carry the same facts as the human rows — final address,
    // requested and effective disclosure, reasons, provenance. Body bytes
    // must never appear: the listing is not an expansion channel, in JSON
    // exactly as on the terminal.
    const f = await fixture("skctl-usecli-effective-json-");
    try {
      await installGuide(f);
      const added = await cli(f, [
        "use",
        "add",
        "--skill",
        "team",
        "guide",
        "--as",
        "review",
        "--disclose",
        "body",
      ]);
      expect(added.exitCode).toBe(0);
      const result = await cli(f, ["use", "list", "--effective", "--json"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const document = JSON.parse(result.stdout) as {
        rows?: {
          address?: string;
          kind?: string;
          requested?: string;
          effective?: string;
        }[];
      };
      // Structured rows: a machine consumer finds them by key, not by
      // parsing a human table.
      expect(Array.isArray(document.rows)).toBe(true);
      const row = document.rows?.find((entry) => entry.address === ":review");
      expect(row).toBeDefined();
      expect(row?.requested).toBe("body");
      expect(row?.kind).toBe("skill");
      expect(["description", "body"] as (string | undefined)[]).toContain(row?.effective);
      // No expansion channel: the skill's body bytes never enter the JSON.
      expect(result.stdout).not.toContain("Guide body.");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

// ---------------------------------------------------------------------------
// Honest no-op removal (item 2 of the plan scope).
// ---------------------------------------------------------------------------

test.serial(
  "use remove of a standalone alias that does not exist exits 0 reporting an honest no-op",
  async () => {
    // A removal whose target was never registered is not an error: nothing
    // existed to remove, nothing changed, and the user is told exactly
    // that — never a fake "Removed" claim. :nope is chosen so a partial
    // match against the real entry cannot pass for the wrong reason.
    const f = await fixture("skctl-usecli-remove-nope-");
    try {
      await installGuide(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(added.exitCode).toBe(0);
      const before = await snapshotConfig(f);
      const result = await cli(f, ["use", "remove", ":nope"]);
      expect(result.exitCode).toBe(0);
      // Honest reporting: either silence or an explicit no-op statement —
      // never a claim that :nope was removed.
      expect(result.stdout).not.toMatch(/removed\b[^.\n]*:nope|:nope[^\n]*removed/iu);
      // Zero writes: nothing existed, so nothing may change anywhere.
      await expectZeroWrite(f, before);
      // The real entry is untouched.
      const entries = await agentEntries(f);
      expect(entries.skills?.review).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

// ---------------------------------------------------------------------------
// PROJECT_NOT_FOUND outside any project (item 4 of the plan scope).
// ---------------------------------------------------------------------------

test.serial(
  "outside any project a project-scope write keeps the PROJECT_NOT_FOUND code and explains the directory, skctl init and --project",
  async () => {
    // A bare directory: no skctl.jsonc upward, no Git worktree — mkdtemp
    // guarantees both. Read commands legitimately degrade to a global-only
    // workspace there (exit 0 is correct behavior for them), so this case
    // must drive a command that genuinely requires the project root: a
    // project-scope write. writeConfig resolves the root before touching
    // anything, so `use add` at the default project scope surfaces
    // PROJECT_NOT_FOUND — and the message must let the user act without
    // guessing.
    const f = await fixture("skctl-usecli-no-project-");
    try {
      const bare = join(f.root, "bare");
      await mkdir(bare, { recursive: true });
      const child = Bun.spawn([process.execPath, cliEntry, "use", "add", "opencli"], {
        cwd: bare,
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
      expect(exitCode).not.toBe(0);
      expect(stdout).toBe("");
      // The exact error code survives — hosts and scripts depend on it.
      expect(stderr).toContain("PROJECT_NOT_FOUND");
      // The directory the lookup started from, verbatim.
      expect(stderr).toContain(bare);
      // Both remedies by their exact spellings.
      expect(stderr).toContain("skctl init");
      expect(stderr).toContain("--project");
    } finally {
      await f.cleanup();
    }
  },
  20000,
);
