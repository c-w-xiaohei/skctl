import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "jsonc-parser";
import { expectedArtifactName } from "./smoke";

/**
 * Packaged cross-version rebind evidence: a review saved by the old CLI with
 * `rebind preview --json` is applied by the candidate CLI with `rebind apply`
 * against the same physical project directory. Every project byte before the
 * apply is produced by the old binary through its real CLI commands.
 *
 * SKCTL_NEW_BIN selects the candidate binary and defaults to the packaged
 * artifact in dist. SKCTL_OLD_BIN selects the preserved pre-migration binary;
 * without it the candidate plays both roles, which exercises the same flow as
 * a same-version regression but is not cross-version evidence. The mode is
 * decided by the resolved binary paths, not by which variable was set: two
 * paths to one binary are a same-version regression either way. The mode is
 * part of every test title so reports cannot confuse the two.
 */
const newBinary = resolve(
  process.env.SKCTL_NEW_BIN ?? join(import.meta.dir, "../..", "dist", expectedArtifactName()),
);
const oldBinary = resolve(process.env.SKCTL_OLD_BIN ?? newBinary);
const evidence = oldBinary === newBinary ? "same-version regression" : "cross-version";

const guideBytes = "---\nname: guide\ndescription: Guide\n---\nBody\n";

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly stateFile: string;
  readonly configFile: string;
  readonly env: Record<string, string>;
  readonly dispose: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "skctl-rebind-compat-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  return {
    root,
    project,
    stateFile: join(root, "state", "state.json"),
    configFile: join(project, "skctl.jsonc"),
    env: {
      ...process.env,
      HOME: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "xdg-config"),
      XDG_CACHE_HOME: join(root, "xdg-cache"),
      SKCTL_STATE_DIR: join(root, "state"),
      SKCTL_SOURCE_CACHE_DIR: join(root, "source-cache"),
    } as Record<string, string>,
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

async function run(binary: string, f: Fixture, args: readonly string[]) {
  const child = Bun.spawn([binary, "--project", f.project, ...args], {
    cwd: f.root,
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

async function succeed(binary: string, f: Fixture, args: readonly string[]) {
  const result = await run(binary, f, args);
  expect({ args, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
    args,
    exitCode: 0,
    stderr: "",
  });
  return result;
}

/**
 * Two local Sources share one physical origin, `guide` is installed from
 * `first`, and `daily` holds one direct membership. Mirrors the integration
 * fixture of packages/skill-core/test/integration/identity-management.test.ts,
 * but every step is a real process of the old binary.
 */
async function prepare(f: Fixture) {
  const skills = join(f.root, "skills");
  await mkdir(join(skills, "guide"), { recursive: true });
  await writeFile(join(skills, "guide", "SKILL.md"), guideBytes);
  await writeFile(f.configFile, "{}\n");
  for (const args of [
    ["source", "register", "local", "first", skills],
    ["source", "register", "local", "next", skills],
    ["install", "first", "guide"],
    ["collection", "create", "daily"],
    ["collection", "member", "add", "daily", "alias", "first", "guide"],
  ] as const)
    await succeed(oldBinary, f, args);
}

/** Deterministic deep object-key reversal. JSON object key order is not semantic; arrays are preserved. */
function shuffleKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shuffleKeysDeep);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, item]) => [key, shuffleKeysDeep(item)]),
    );
  return value;
}

type Case = {
  readonly name: string;
  readonly shuffleState?: true;
  readonly drift?: "comment" | "member";
  readonly tamperOwner?: true;
  readonly outcome: "applied" | "conflict";
};

const cases: readonly Case[] = [
  { name: "the unchanged review applies", outcome: "applied" },
  {
    name: "non-default state key order still applies",
    shuffleState: true,
    outcome: "applied",
  },
  {
    name: "a comment-only edit after the preview is rejected",
    drift: "comment",
    outcome: "conflict",
  },
  {
    name: "a membership added after the preview is rejected",
    drift: "member",
    outcome: "conflict",
  },
  { name: "a tampered review owner is rejected", tamperOwner: true, outcome: "conflict" },
];

for (const entry of cases)
  test(`${evidence}: old rebind preview, new apply — ${entry.name}`, async () => {
    const f = await fixture();
    try {
      await prepare(f);
      if (entry.shuffleState) {
        const original = await readFile(f.stateFile, "utf8");
        const shuffled = JSON.stringify(shuffleKeysDeep(JSON.parse(original)));
        expect(shuffled).not.toBe(original);
        await writeFile(f.stateFile, shuffled);
      }
      const previewed = await succeed(oldBinary, f, [
        "rebind",
        "preview",
        "first",
        "guide",
        "next",
        "--json",
      ]);
      const review = JSON.parse(previewed.stdout);
      expect(review.directMemberships).toHaveLength(1);
      const reviewFile = join(f.root, "review.json");
      await writeFile(
        reviewFile,
        entry.tamperOwner ? JSON.stringify({ ...review, owner: "first" }) : previewed.stdout,
      );
      if (entry.drift === "comment") await appendFile(f.configFile, "// reviewed after the fact\n");
      if (entry.drift === "member")
        await succeed(oldBinary, f, [
          "collection",
          "member",
          "add",
          "daily",
          "second",
          "first",
          "guide",
        ]);
      const before = await Promise.all(
        [f.configFile, f.stateFile].map((file) => readFile(file, "utf8")),
      );
      const applied = await run(newBinary, f, ["rebind", "apply", reviewFile]);
      if (entry.outcome === "applied") {
        expect({ exitCode: applied.exitCode, stderr: applied.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(parse(await readFile(f.configFile, "utf8")).collections.daily.members.alias).toEqual(
          { source: "next", path: "guide" },
        );
        const state = JSON.parse(await readFile(f.stateFile, "utf8"));
        expect(state.installed).toHaveLength(1);
        expect(state.installed[0]).toMatchObject({ source: "next", path: "guide" });
        expect(await readFile(join(f.root, "skills", "guide", "SKILL.md"), "utf8")).toBe(
          guideBytes,
        );
      } else {
        expect(applied.exitCode).toBe(2);
        expect(applied.stderr).toContain("CONFIG_CONFLICT");
        expect(
          await Promise.all([f.configFile, f.stateFile].map((file) => readFile(file, "utf8"))),
        ).toEqual(before);
      }
    } finally {
      await f.dispose();
    }
  });
