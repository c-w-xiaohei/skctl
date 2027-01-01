/**
 * Standalone alias keys must be own properties of the
 * settings object, never resolved through the Object prototype chain.
 *
 * A prototype-inherited value is not a registration:
 * - `use remove :toString` on a project without that entry is a no-op —
 *   honest reporting, exit 0, zero writes; it must never print a fake
 *   "Removed" claim just because Object.prototype.toString exists.
 * - `use add --skill ... --as toString` must register normally: the
 *   inherited Object.prototype members are not "existing different
 *   content", so no conflict may be reported, and the write must create a
 *   real own key.
 *
 * Positive own-key behavior is locked alongside: registering `constructor`
 * works, re-registering the same target under the same alias only updates
 * the given fields, and a real registration of a different target under a
 * prototype-named alias is still refused as a conflict.
 *
 * Everything drives real piped subprocesses against real isolated
 * environments — no injected API, no fake TTY.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "jsonc-parser";

const cliEntry = resolve(import.meta.dir, "../../src/main.ts");

const guideText = "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n";
const extraText = "---\nname: extra\ndescription: Extra\n---\n\nExtra body.\n";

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

async function installBoth(f: Fixture) {
  const result = await cli(f, ["install", "team", "guide", "extra"]);
  if (result.exitCode !== 0)
    throw new Error(`fixture install failed: rc=${result.exitCode} stderr=${result.stderr}`);
}

const agentFile = (f: Fixture) => join(f.project, "skctl.agent.jsonc");

async function agentEntries(f: Fixture): Promise<{
  skills?: Record<string, { source: string; path: string; description?: string }>;
}> {
  return parse(await readFile(agentFile(f), "utf8")) as never;
}

/**
 * Own-value lookup by dynamic alias. Object.entries carries own enumerable
 * keys only, so neither the lookup nor its type ever touches the prototype
 * chain — unlike `entries.skills?.toString`, which TypeScript resolves to
 * the Object.prototype method type.
 */
const entryAt = (
  entries: { skills?: Record<string, { source: string; path: string; description?: string }> },
  alias: string,
) => Object.entries(entries.skills ?? {}).find(([key]) => key === alias)?.[1];

test.serial(
  "use remove :toString with an existing skills object but no own toString key is an honest no-op: exit 0, accurate report, every byte unchanged",
  async () => {
    // The exact premise of the defect: the auxiliary file already carries a
    // skills object (a real registration under a different alias), and
    // toString is not an own key of it — only an inherited prototype member.
    // An existence check reaching through the prototype chain misreads this
    // state as a registration.
    const f = await fixture("skctl-proto-remove-skills-");
    try {
      await installBoth(f);
      const registered = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "review"]);
      expect(registered.exitCode).toBe(0);
      // Premise proof before measurement: the skills object really exists
      // with exactly one entry, and that entry is not toString.
      const entries = await agentEntries(f);
      expect(entries.skills).toBeDefined();
      expect(Object.keys(entries.skills!)).toEqual(["review"]);
      const before = {
        main: await readFile(join(f.project, "skctl.jsonc"), "utf8"),
        agent: await readFile(agentFile(f), "utf8"),
        state: await readFile(join(f.root, "state", "state.json"), "utf8").catch(() => undefined),
      };
      const result = await cli(f, ["use", "remove", ":toString"]);
      expect(result.exitCode).toBe(0);
      // Accurate reporting: the user is told nothing was registered — never
      // a claim that :toString was removed.
      expect(result.stdout).not.toMatch(/removed\b[^.\n]*:toString|:toString[^\n]*removed/iu);
      // Zero writes: the existing skills object, the main configuration, the
      // auxiliary file and the private state all keep their exact bytes — a
      // no-op that materializes or rewrites anything is a defect.
      expect(await readFile(join(f.project, "skctl.jsonc"), "utf8")).toBe(before.main);
      expect(await readFile(agentFile(f), "utf8")).toBe(before.agent);
      expect(
        await readFile(join(f.root, "state", "state.json"), "utf8").catch(() => undefined),
      ).toBe(before.state);
      // The real entry is untouched.
      const after = await agentEntries(f);
      expect(after.skills?.review).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use remove :toString without any auxiliary file is an honest no-op: exit 0, no fake removal claim, zero writes",
  async () => {
    // Control boundary: with no auxiliary file at all the same honest no-op
    // holds — the fix must not need the file to exist to report accurately.
    const f = await fixture("skctl-proto-remove-");
    try {
      await installBoth(f);
      const before = await readFile(join(f.project, "skctl.jsonc"), "utf8");
      const result = await cli(f, ["use", "remove", ":toString"]);
      expect(result.exitCode).toBe(0);
      // Honest reporting: either silence or an explicit no-op statement —
      // never a claim that :toString was removed.
      expect(result.stdout).not.toMatch(/removed\b[^.\n]*:toString|:toString[^\n]*removed/iu);
      // Zero writes: nothing existed, so nothing may change anywhere — the
      // main configuration keeps its exact bytes and the auxiliary file is
      // never materialized by a no-op.
      expect(await readFile(join(f.project, "skctl.jsonc"), "utf8")).toBe(before);
      expect(await Bun.file(agentFile(f)).exists()).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill --as toString with an existing skills object registers an own key without a false prototype conflict",
  async () => {
    // The exact premise of the defect: the auxiliary file already carries a
    // skills object (a real registration under a different alias targeting a
    // different Skill), and toString is not an own key of it. A lookup
    // reaching through the prototype chain misreads the inherited
    // Object.prototype.toString as existing different content and refuses
    // the registration as a conflict.
    const f = await fixture("skctl-proto-add-");
    try {
      await installBoth(f);
      const seeded = await cli(f, ["use", "add", "--skill", "team", "extra", "--as", "review"]);
      expect(seeded.exitCode).toBe(0);
      // Premise proof before measurement: the skills object really exists
      // and toString is not an own key of it.
      const preEntries = await agentEntries(f);
      expect(preEntries.skills).toBeDefined();
      expect(Object.hasOwn(preEntries.skills ?? {}, "toString")).toBe(false);
      const result = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "toString"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // The registration is a real own key with the exact target — the JSONC
      // document can only carry own keys, so presence here is proof the
      // write is correct.
      const entries = await agentEntries(f);
      expect(Object.hasOwn(entries.skills ?? {}, "toString")).toBe(true);
      expect(entryAt(entries, "toString")).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use add --skill --as constructor with an existing skills object registers an own key without a false prototype conflict",
  async () => {
    // constructor is the other prototype member whose inherited value is an
    // object-shaped function — the strongest false-positive candidate. Same
    // premise as the toString case: a skills object already exists and
    // constructor is not an own key of it.
    const f = await fixture("skctl-proto-ctor-");
    try {
      await installBoth(f);
      const seeded = await cli(f, ["use", "add", "--skill", "team", "extra", "--as", "review"]);
      expect(seeded.exitCode).toBe(0);
      const preEntries = await agentEntries(f);
      expect(preEntries.skills).toBeDefined();
      expect(Object.hasOwn(preEntries.skills ?? {}, "constructor")).toBe(false);
      const result = await cli(f, [
        "use",
        "add",
        "--skill",
        "team",
        "guide",
        "--as",
        "constructor",
      ]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const entries = await agentEntries(f);
      expect(Object.hasOwn(entries.skills ?? {}, "constructor")).toBe(true);
      expect(entryAt(entries, "constructor")).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "re-registering the same target under a prototype-named own key updates only the given fields",
  async () => {
    // Own-key correctness in the positive direction: once toString is really
    // registered for team/guide, a second registration for the same target
    // must not conflict — it updates the explicitly given fields exactly
    // like any other alias.
    const f = await fixture("skctl-proto-readd-");
    try {
      await installBoth(f);
      const first = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "toString"]);
      expect(first.exitCode).toBe(0);
      const second = await cli(f, [
        "use",
        "add",
        "--skill",
        "team",
        "guide",
        "--as",
        "toString",
        "--description",
        "updated entry",
      ]);
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const entries = await agentEntries(f);
      expect(entryAt(entries, "toString")).toEqual({
        source: "team",
        path: "guide",
        description: "updated entry",
      });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "a real registration of a different target under a prototype-named own key is still a conflict with zero writes",
  async () => {
    // The protection must survive the fix: when the own key really exists
    // and points at a different target, the conflict fires exactly like for
    // any other alias — prototype-safety must never mean conflict-blindness.
    const f = await fixture("skctl-proto-conflict-");
    try {
      await installBoth(f);
      const first = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "toString"]);
      expect(first.exitCode).toBe(0);
      const before = await readFile(agentFile(f), "utf8");
      const second = await cli(f, ["use", "add", "--skill", "team", "extra", "--as", "toString"]);
      expect(second.exitCode).not.toBe(0);
      expect(second.stderr).toContain("toString");
      // A refused write changes nothing: the original registration bytes survive exactly.
      expect(await readFile(agentFile(f), "utf8")).toBe(before);
      const entries = await agentEntries(f);
      expect(entryAt(entries, "toString")).toEqual({ source: "team", path: "guide" });
    } finally {
      await f.cleanup();
    }
  },
  20000,
);

test.serial(
  "use remove :toString retracts a real own-key registration exactly like any other alias",
  async () => {
    const f = await fixture("skctl-proto-remove-own-");
    try {
      await installBoth(f);
      const added = await cli(f, ["use", "add", "--skill", "team", "guide", "--as", "toString"]);
      expect(added.exitCode).toBe(0);
      const removed = await cli(f, ["use", "remove", ":toString"]);
      expect({ exitCode: removed.exitCode, stderr: removed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const entries = await agentEntries(f);
      // The own key is gone. A lookup through the prototype chain always
      // finds Object.prototype.toString, so own-key absence is the only
      // honest assertion here — the parsed document itself is a plain
      // object and inherits the prototype like any other.
      expect(Object.hasOwn(entries.skills ?? {}, "toString")).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  20000,
);
