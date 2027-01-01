import * as api from "../../src/index";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Exit, type Effect } from "effect";
import { failure, run, runExit, type CoreProvided } from "../effect-kit";

/**
 * Mutation cancellation contract. A mutation keeps a committed outcome as a real
 * receipt: cancellation requested after the transaction commit cannot replace it,
 * while cancellation before publication still stops the operation cleanly. Every
 * case asserts only the correct outcome — never the broken one. The post-commit
 * cases run on an uninterruptible fiber, the contract every host mutation
 * follows: the committed write lands on disk and the receipt survives as a
 * success, while pre-commit cancellation still lands inside the operation.
 */

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-mutation-cancel-"));
  const global = join(root, "global.jsonc");
  const project = join(root, "skctl.jsonc");
  await writeFile(global, "{}\n");
  await writeFile(project, "{}\n");
  return {
    root,
    global,
    project,
    state: join(root, "state"),
    options: { cwd: root, userConfigPath: global },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Two local Sources with one installable Skill, installed through `first`. */
async function installableSkill(f: Fixture) {
  const skills = join(f.root, "skills");
  await mkdir(join(skills, "guide"), { recursive: true });
  await writeFile(join(skills, "guide", "SKILL.md"), "---\nname: guide\ndescription: Guide\n---\n");
  for (const id of ["first", "next"])
    await run(
      api.registerSource({
        level: "project",
        id,
        binding: { kind: "local", path: skills, root: "" },
      }),
      f.options,
    );
}

const stateFile = (f: Fixture) => join(f.state, "state.json");
const readBytes = (path: string) => readFile(path, "utf8").catch(() => undefined);
const stagingEntries = async (f: Fixture) =>
  readdir(join(f.state, "staging")).catch(() => [] as string[]);

const BARRIER_AT = "SKCTL_TEST_BARRIER_AT";
const BARRIER_RELEASE = "SKCTL_TEST_BARRIER_RELEASE";

/**
 * Starts the operation with the committed-transaction checkpoint barrier, waits
 * for the committed marker, then cancels and releases the barrier. The release
 * is written in `finally` so a failing assertion can never wedge the fiber.
 */
async function cancelAfterCommit<A, E>(f: Fixture, operation: Effect.Effect<A, E, CoreProvided>) {
  const release = join(f.root, `release-${crypto.randomUUID()}`);
  const previousAt = process.env[BARRIER_AT];
  const previousRelease = process.env[BARRIER_RELEASE];
  process.env[BARRIER_AT] = "transaction-committed";
  process.env[BARRIER_RELEASE] = release;
  const controller = new AbortController();
  // The cleanup join is typed loosely on purpose: the exact exit type belongs
  // to the running handle inside the try, including the layer construction
  // failure channel `runExit` adds to the operation's own union.
  let pending: Promise<unknown> | undefined;
  try {
    // The post-commit contract only exists on an uninterruptible fiber: a
    // committed write must survive as a receipt, so this harness always runs
    // the operation the way every host mutation does.
    const running = runExit(operation, f.options, controller.signal, true);
    pending = running;
    let committed: string | undefined;
    for (let i = 0; i < 1000 && !committed; i++) {
      const names = await readdir(join(f.state, "transactions")).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const marker = JSON.parse(await readFile(join(f.state, "transactions", name), "utf8")) as {
          status?: string;
        };
        if (marker.status === "committed") committed = name;
      }
      if (!committed) await Bun.sleep(10);
    }
    if (!committed) throw new Error("Operation never reached the committed checkpoint");
    controller.abort();
    // The barrier checkpoint spins until this file exists, so the release must
    // be written before awaiting the fiber; awaiting first would deadlock.
    await writeFile(release, "go");
    return await running;
  } finally {
    // Failure paths before the explicit release still unblock the fiber here.
    await writeFile(release, "go");
    await pending?.catch(() => undefined);
    if (previousAt === undefined) delete process.env[BARRIER_AT];
    else process.env[BARRIER_AT] = previousAt;
    if (previousRelease === undefined) delete process.env[BARRIER_RELEASE];
    else process.env[BARRIER_RELEASE] = previousRelease;
  }
}

test("a cancelled-before-publication config write reports CANCELLED without touching bytes or staging", async () => {
  const f = await fixture();
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    const configBefore = await readBytes(f.project);
    const controller = new AbortController();
    const pending = runExit(
      api.registerSource({
        level: "project",
        id: "team",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
      f.options,
      controller.signal,
      true,
    );
    controller.abort();
    const exit = await pending;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(failure(exit).code).toBe("CANCELLED");
    expect(await readBytes(f.project)).toBe(configBefore);
    expect(await readBytes(stateFile(f))).toBeUndefined();
    expect(await stagingEntries(f)).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a cancelled-before-publication install reports CANCELLED without touching bytes or staging", async () => {
  const f = await fixture();
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    await installableSkill(f);
    const configBefore = await readBytes(f.project);
    const stateBefore = await readBytes(stateFile(f));
    const controller = new AbortController();
    const pending = runExit(
      api.installSkills({ source: "first", paths: ["guide"] }),
      f.options,
      controller.signal,
      true,
    );
    controller.abort();
    const exit = await pending;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(failure(exit).code).toBe("CANCELLED");
    expect(await readBytes(f.project)).toBe(configBefore);
    expect(await readBytes(stateFile(f))).toBe(stateBefore);
    expect(await stagingEntries(f)).toEqual([]);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a config write cancelled after the transaction commit must survive as a success receipt", async () => {
  const f = await fixture();
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    const exit = await cancelAfterCommit(
      f,
      api.registerSource({
        level: "project",
        id: "team",
        binding: { kind: "local", path: "./skills", root: "" },
      }),
    );
    // The write itself commits regardless of how the fiber reports it, so the
    // disk evidence comes first.
    expect(await readFile(f.project, "utf8")).toContain('"team"');
    expect(await stagingEntries(f)).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("an install cancelled after the transaction commit must survive as a success receipt", async () => {
  const f = await fixture();
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    await installableSkill(f);
    const exit = await cancelAfterCommit(
      f,
      api.installSkills({ source: "first", paths: ["guide"] }),
    );
    const state = JSON.parse(await readFile(stateFile(f), "utf8"));
    expect(state.installed).toHaveLength(1);
    expect(state.installed[0]).toMatchObject({ source: "first", path: "guide" });
    expect(await stagingEntries(f)).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a rebind cancelled after the transaction commit must survive as a success receipt", async () => {
  const f = await fixture();
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    await installableSkill(f);
    await run(api.installSkills({ source: "first", paths: ["guide"] }), f.options);
    const request = { source: "first", path: "guide", owner: "next" };
    const impact = (await run(api.previewRebind(request), f.options)).value;
    expect(impact.allowed).toBe(true);
    const exit = await cancelAfterCommit(
      f,
      api.rebindSkill({ ...request, reviewedImpact: impact }),
    );
    expect((await run(api.getWorkspace(), f.options)).value.installedSkills[0]!.address).toEqual({
      source: "next",
      path: "guide",
    });
    expect(await stagingEntries(f)).toEqual([]);
    expect(Exit.isSuccess(exit)).toBe(true);
  } finally {
    delete process.env.SKCTL_STATE_DIR;
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a network-blocked Config adoption cancel settles promptly without publishing the adoption", async () => {
  const f = await fixture();
  const revision = "a".repeat(40);
  let requests = 0;
  const hanging = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Beyond the test's own timeout so the server never ends the operation
    // first: only cancellation may settle it.
    idleTimeout: 120,
    async fetch(request) {
      requests++;
      // A peer that never answers; cancellation alone may end the operation.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 60_000);
        const stop = () => {
          clearTimeout(timer);
          resolve();
        };
        request.signal.addEventListener("abort", stop, { once: true });
        if (request.signal.aborted) stop();
      });
      return new Response(null, { status: 499 });
    },
  });
  const proxies = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ];
  const saved = new Map(proxies.map((key) => [key, process.env[key]]));
  const savedState = process.env.SKCTL_STATE_DIR;
  // Operations in flight, joined in `finally` after the server is forced down
  // so a broken cancellation can never leak the fiber past the test.
  const operations: Promise<unknown>[] = [];
  let stuckTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    process.env.SKCTL_STATE_DIR = f.state;
    process.env.NO_PROXY = "*";
    process.env.no_proxy = "*";
    for (const key of proxies.filter((key) => !key.toLowerCase().startsWith("no_proxy")))
      delete process.env[key];
    await run(
      api.registerConfigSource({
        level: "project",
        id: "shared",
        binding: { kind: "git", origin: hanging.url.toString(), root: "", ref: "main" },
      }),
      f.options,
    );
    const controller = new AbortController();
    const pending = runExit(
      api.adoptConfigSource({ id: "shared", exactRevision: revision }),
      f.options,
      controller.signal,
      true,
    );
    operations.push(pending);
    for (let i = 0; i < 1000 && requests === 0; i++) await Bun.sleep(10);
    expect(requests).toBeGreaterThan(0);
    controller.abort();
    const stuck = new Promise<"stuck">((resolve) => {
      stuckTimer = setTimeout(() => resolve("stuck"), 15000);
    });
    const outcome = await Promise.race([pending.then(() => "settled" as const), stuck]);
    clearTimeout(stuckTimer);
    stuckTimer = undefined;
    expect(outcome).toBe("settled");
    const exit = await pending;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(failure(exit).code).toBe("CANCELLED");
    const text = await readBytes(stateFile(f));
    const configs = text ? (JSON.parse(text) as { configs?: Record<string, unknown> }).configs : {};
    expect(configs?.shared).toBeUndefined();
  } finally {
    if (stuckTimer) clearTimeout(stuckTimer);
    // Forcing every connection down unblocks the operation even when its
    // cancellation is broken, so the fiber is joined instead of leaked.
    await hanging.stop(true);
    for (const operation of operations)
      await operation.then(
        () => undefined,
        () => undefined,
      );
    for (const [key, value] of saved)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    if (savedState === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = savedState;
    await rm(f.root, { recursive: true, force: true });
  }
}, 30000);
