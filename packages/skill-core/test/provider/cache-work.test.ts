import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { cp, readFile, rm, writeFile, utimes } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import * as git from "isomorphic-git";
import { Cause, Effect, Exit, Fiber, Layer, Option, Supervisor } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { compareSource } from "../../src/source/service";
import { withRepository } from "../../src/source/service/remote/cache";
import { GitObjects } from "../../src/source/service/remote/objects";
import { environmentLayer } from "../../src/runtime/environment";
import { repositoryFixture } from "./repository-fixture";
import { createExecutableFixture } from "../executable-fixture";
import { GitTransfer } from "../../src/source/service/remote/git";
import * as files from "../../src/storage/files";
import { WriteFailed } from "../../src/storage/errors";
import { ConfigInvalid } from "../../src/config/errors";

let value: Awaited<ReturnType<typeof fixture>>;
let savedCache: string | undefined;
let root: string | undefined;
beforeEach(async () => {
  root = undefined;
  savedCache = process.env.SKCTL_SOURCE_CACHE_DIR;
  value = await fixture();
});
afterEach(async () => {
  mock.restore();
  if (savedCache === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
  else process.env.SKCTL_SOURCE_CACHE_DIR = savedCache;
  if (root) await rm(root, { recursive: true, force: true });
});

const layer = (transport?: string) =>
  Layer.merge(
    environmentLayer({
      cwd: "/",
      ...(transport === undefined ? {} : { sourceTransport: () => transport }),
    }),
    BunServices.layer,
  );

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return failure instanceof Error && "_tag" in failure && typeof failure._tag === "string"
    ? failure._tag
    : undefined;
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) return exit.cause;
  throw new Error("Expected failure, got success");
};

async function fixture() {
  const paths = Array.from({ length: 8 }, (_, index) => `skill-${index}`);
  const files = Object.fromEntries([
    ...paths.map((path) => [
      `skills/${path}/SKILL.md`,
      `---\nname: ${path}\ndescription: ${path}\n---\n`,
    ]),
    ...Array.from({ length: 128 }, (_, index) => [
      `unrelated/group-${index}/file`,
      `unique ${index}`,
    ]),
    // Sized blobs for content-limit batching cases: small stays under any
    // reasonable cap, big crosses a low cap but not the text limit.
    ["sizes/small.txt", "small content"],
    ["sizes/big.txt", "big ".repeat(64)],
  ]);
  const value = await repositoryFixture(files);
  root = value.root;
  process.env.SKCTL_SOURCE_CACHE_DIR = join(value.root, "cache");
  const context = {
    binding: {
      id: "team",
      kind: "git" as const,
      origin: "https://example.test/work.git",
      ref: "main",
      root: "skills",
      provenance: { level: "project" as const },
      selectors: [],
    },
  };
  const transport = () => value.bare;
  const evidence = paths.map((path) => ({ path, digest: "a".repeat(64), revision: value.commit }));
  await Effect.runPromise(
    Effect.provide(compareSource(context, evidence, { commit: value.commit }), layer(value.bare)),
  );
  const request = {
    origin: context.binding.origin,
    kind: "git" as const,
    ref: "main",
  };
  const key = new Bun.CryptoHasher("sha256").update(request.origin).digest("hex");
  const directory = join(process.env.SKCTL_SOURCE_CACHE_DIR, "origins", key, "objects.git");
  return {
    ...value,
    paths,
    context,
    evidence,
    request,
    directory,
    transport,
  };
}

test("warm comparisons read only selected distinct subtrees; legacy repeated commits do not repeat closure walks", async () => {
  const read = spyOn(git, "readTree");
  const closure = spyOn(GitObjects.prototype, "verifyTree");
  for (const evidence of [
    value.evidence,
    value.evidence.map((item) => ({
      ...item,
      tree: {
        objectFormat: "sha1" as const,
        objectId: value.entries.find((entry) => entry.path === `skills/${item.path}`)!.sha,
      },
    })),
  ]) {
    read.mockClear();
    closure.mockClear();
    const started = performance.now();
    const result = await Effect.runPromise(
      Effect.provide(
        compareSource(value.context, evidence, { commit: value.commit }),
        layer("/unavailable"),
      ),
    );
    expect(result?.unchanged).toEqual(value.paths);
    expect(result?.removed).toEqual([]);
    expect(read.mock.calls.length).toBeLessThanOrEqual(value.paths.length + 2);
    expect(closure).not.toHaveBeenCalled();
    // Work-count assertions identify the cause; this generous end-to-end
    // ceiling also catches other accidental unbounded local processing.
    expect(performance.now() - started).toBeLessThan(2000);
  }
});

test.each(["missing", "corrupt"] as const)(
  "%s selected subtree never becomes upstream removal; only missing content can be repaired",
  async (failure) => {
    const child = value.entries.find((entry) => entry.path === "skills/skill-0")!.sha;
    // Use the fixture's real loose objects so one child can disappear while
    // the root and its indexed exact revision remain intact.
    await rm(value.directory, { recursive: true });
    await cp(join(value.work, ".git"), value.directory, { recursive: true });
    const target = join(value.directory, "objects", child.slice(0, 2), child.slice(2));
    await rm(target);
    if (failure === "corrupt") await writeFile(target, "corrupt object");
    const metadata = spyOn(GitTransfer.prototype, "metadata");
    const offlineExit = await Effect.runPromiseExit(
      Effect.provide(
        withRepository(value.request, (reader) =>
          Effect.gen(function* () {
            const version = yield* reader.revision({ commit: value.commit, offline: true });
            if (!version) return yield* Effect.die(new Error("warm revision must exist"));
            yield* version.readTree(value.tree);
            yield* version.readTree(value.entries.find((entry) => entry.path === "skills")!.sha);
            yield* version.readTree(child);
          }),
        ),
        layer(value.bare),
      ),
    );
    expect(failureTag(offlineExit)).toBe("PROVIDER_INTEGRITY_FAILED");
    expect(metadata).not.toHaveBeenCalled();
    if (failure === "missing") {
      await Effect.runPromise(
        Effect.provide(
          withRepository(value.request, (reader) =>
            Effect.gen(function* () {
              const version = yield* reader.revision({ commit: value.commit });
              const results = yield* Effect.all(
                [version.readTree(child), version.readTree(child)],
                { concurrency: "unbounded" },
              );
              expect(results[0]).toEqual(results[1]);
            }),
          ),
          layer(value.bare),
        ),
      );
    }
    const pendingExit = await Effect.runPromiseExit(
      Effect.provide(
        compareSource(value.context, value.evidence, { commit: value.commit }),
        layer(value.bare),
      ),
    );
    if (failure === "missing") {
      expect(Exit.isSuccess(pendingExit)).toBe(true);
      if (Exit.isSuccess(pendingExit)) expect(pendingExit.value?.unchanged).toEqual(value.paths);
    } else expect(failureTag(pendingExit)).toBe("PROVIDER_INTEGRITY_FAILED");
    expect(metadata).toHaveBeenCalledTimes(1);
  },
);

test("different current and legacy commits retain exact results without rewalking either closure per Skill", async () => {
  await writeFile(join(value.work, "skills/skill-0/SKILL.md"), "new marker");
  await value.git("add", ".");
  await value.git("commit", "-m", "one selected root changed");
  await value.git("push", value.bare, "HEAD:main");
  const current = await value.git("rev-parse", "HEAD");
  await Effect.runPromise(
    Effect.provide(
      compareSource(value.context, value.evidence, { commit: current }),
      layer(value.bare),
    ),
  );
  const read = spyOn(git, "readTree");
  const closure = spyOn(GitObjects.prototype, "verifyTree");
  const result = await Effect.runPromise(
    Effect.provide(
      compareSource(value.context, value.evidence, { commit: current }),
      layer("/unavailable"),
    ),
  );
  expect(result?.changed).toEqual(["skill-0"]);
  expect(result?.unchanged).toEqual(value.paths.slice(1));
  expect(read.mock.calls.length).toBeLessThanOrEqual(value.paths.length + 5);
  expect(closure).not.toHaveBeenCalled();
});

test("unrelated cached subtree loss does not broaden a warm Source read or trigger acquisition", async () => {
  await rm(value.directory, { recursive: true });
  await cp(join(value.work, ".git"), value.directory, { recursive: true });
  const unrelated = value.entries.find((entry) => entry.path === "unrelated")!.sha;
  await rm(join(value.directory, "objects", unrelated.slice(0, 2), unrelated.slice(2)));
  const metadata = spyOn(GitTransfer.prototype, "metadata");
  const result = await Effect.runPromise(
    Effect.provide(
      compareSource(value.context, value.evidence, { commit: value.commit }),
      layer("/unavailable"),
    ),
  );
  expect(result?.unchanged).toEqual(value.paths);
  expect(metadata).not.toHaveBeenCalled();
});

test("ref reuse partitions cover the TTL edge, future clock values and explicit retained reads", async () => {
  const path = join(value.directory, "../cache.json");
  const index = JSON.parse(await readFile(path, "utf8"));
  const now = Date.now();
  spyOn(Date, "now").mockReturnValue(now);
  const resolve = spyOn(GitTransfer.prototype, "resolve");
  const metadata = spyOn(GitTransfer.prototype, "metadata");
  for (const [age, queries] of [
    [29_999, 0],
    [30_000, 1],
    [-1, 1],
  ] as const) {
    index.refs.main = { commit: value.commit, observedAt: now - age };
    await writeFile(path, JSON.stringify(index));
    resolve.mockClear();
    metadata.mockClear();
    await Effect.runPromise(
      Effect.provide(
        withRepository(value.request, (reader) =>
          Effect.gen(function* () {
            const revision = yield* reader.revision({ current: true });
            expect(revision.version.commit).toBe(value.commit);
            expect(revision.version.observedAt).toBe(queries ? now : now - age);
          }),
        ),
        layer(value.bare),
      ),
    );
    expect(resolve).toHaveBeenCalledTimes(queries);
    expect(metadata).not.toHaveBeenCalled();
  }
  resolve.mockClear();
  index.refs.main = { commit: value.commit, observedAt: now - 100_000 };
  await writeFile(path, JSON.stringify(index));
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (reader) =>
        Effect.gen(function* () {
          expect((yield* reader.revision({ retained: true }))?.version.observedAt).toBe(
            now - 100_000,
          );
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(resolve).not.toHaveBeenCalled();
});

// runRepositorySession wraps the entire session — warm reads included — in
// withinDeadline(network, "Source read"), while caller cancellation is fiber
// interruption. Both stop the traversal before a second tree read can start.
test.each(["deadline", "caller"] as const)(
  "warm object traversal observes %s cancellation before reading the remaining trees",
  async (kind) => {
    const original = GitObjects.prototype.tree;
    let entered = 0;
    spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, oid) {
      return Effect.gen({ self: this }, function* () {
        ++entered;
        // The deadline variant outlives its budget inside the first tree
        // read; the caller variant is interrupted from outside instead, so
        // its first read must still be open when the interrupt lands.
        // Without a hold the warm read finishes and the traversal enters
        // the second tree before the polling loop can ever observe it.
        if (kind === "deadline") yield* Effect.sleep(1100);
        else yield* Effect.never;
        return yield* original.call(this, oid);
      });
    });
    const fiber = Effect.runFork(
      Effect.provide(
        withRepository(
          { ...value.request, budgetMs: kind === "deadline" ? 1000 : 5000 },
          (reader) =>
            Effect.gen(function* () {
              const version = yield* reader.revision({ commit: value.commit });
              yield* version.readTree(version.version.tree);
            }),
        ),
        layer(value.bare),
      ),
    );
    for (let attempt = 0; attempt < 200 && entered === 0; attempt++) await Bun.sleep(5);
    expect(entered).toBe(1);
    if (kind === "caller") await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (kind === "caller" && Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
    if (kind === "deadline") expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
    expect(entered).toBe(1);
  },
);

const timeoutMessage = <A, E>(exit: Exit.Exit<A, E>) =>
  (Option.getOrNull(Cause.findErrorOption(failureOf(exit))) as Error)?.message;

// The deadline attributes the network transfer actually in flight through
// the session-scoped activity holder: labels are exactly the legacy command
// names, and warm or cache work with no active transfer keeps the generic
// read phase. A PATH shim hangs only the transport subprocess; every other
// git invocation delegates to the real binary.
async function hangingFetchShim() {
  const executable = await createExecutableFixture();
  await fs.mkdir(join(executable, "bin"));
  await writeFile(
    join(executable, "bin", "git"),
    `#!/bin/sh\ncase " $* " in\n*' fetch '*) exec sleep 30;;\nesac\nexec /usr/bin/git "$@"\n`,
    { mode: 0o755 },
  );
  const previous = process.env.PATH;
  process.env.PATH = `${join(executable, "bin")}:${previous}`;
  return {
    restore: async () => {
      process.env.PATH = previous;
      await rm(executable, { recursive: true, force: true });
    },
  };
}

test("a deadline during an in-flight fetch attributes the exact Git transfer phase", async () => {
  await rm(value.directory, { recursive: true });
  const shim = await hangingFetchShim();
  try {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withRepository({ ...value.request, budgetMs: 1200 }, (reader) =>
          reader.revision({ commit: value.commit }),
        ),
        layer(value.bare),
      ),
    );
    expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
    expect(timeoutMessage(exit)).toContain("Git fetch");
    expect(timeoutMessage(exit)).not.toContain("Source read");
  } finally {
    await shim.restore();
  }
}, 15000);

test("a deadline inside warm object work with no active transfer attributes the generic read phase", async () => {
  const original = GitObjects.prototype.tree;
  let entered = 0;
  spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, oid) {
    return Effect.gen({ self: this }, function* () {
      ++entered;
      if (entered === 1) yield* Effect.sleep(30_000);
      return yield* original.call(this, oid);
    });
  });
  const exit = await Effect.runPromiseExit(
    Effect.provide(
      withRepository({ ...value.request, budgetMs: 1200 }, (reader) =>
        Effect.gen(function* () {
          const version = yield* reader.revision({ commit: value.commit });
          yield* version.readTree(version.version.tree);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
  expect(timeoutMessage(exit)).toContain("Source read");
  expect(timeoutMessage(exit)).not.toContain("Git fetch");
}, 15000);

test("concurrent warm reads do not overwrite the attribution of a hanging transfer", async () => {
  // A commit the cache index has never seen forces an online acquisition,
  // while the already cached commit takes the warm path. Both read
  // concurrently in one session; the hanging fetch owns the attribution.
  await writeFile(join(value.work, "skills/skill-0/SKILL.md"), "attribution marker");
  await value.git("add", ".");
  await value.git("commit", "-m", "unfetched commit");
  await value.git("push", value.bare, "HEAD:main");
  const current = await value.git("rev-parse", "HEAD");
  const original = GitObjects.prototype.tree;
  let entered = 0;
  spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, oid) {
    return Effect.gen({ self: this }, function* () {
      ++entered;
      if (entered === 1) yield* Effect.sleep(1_500);
      return yield* original.call(this, oid);
    });
  });
  const shim = await hangingFetchShim();
  try {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withRepository({ ...value.request, budgetMs: 1200 }, (reader) =>
          Effect.all(
            [
              Effect.gen(function* () {
                const online = yield* reader.revision({ commit: current });
                return online.version;
              }),
              Effect.gen(function* () {
                const warm = yield* reader.revision({ commit: value.commit });
                yield* warm.readTree(warm.version.tree);
                return warm.version;
              }),
            ],
            { concurrency: "unbounded" },
          ),
        ),
        layer(value.bare),
      ),
    );
    expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
    expect(timeoutMessage(exit)).toContain("Git fetch");
  } finally {
    await shim.restore();
  }
}, 15000);

test("a completed transfer does not attribute a later local-work deadline to its phase", async () => {
  // The online acquisition completes fast because the transport is local.
  // Only then does warm object work overrun the budget: the attribution was
  // released on the command's clean exit, so the phase stays generic.
  await writeFile(join(value.work, "skills/skill-0/SKILL.md"), "second marker");
  await value.git("add", ".");
  await value.git("commit", "-m", "fast unfetched commit");
  await value.git("push", value.bare, "HEAD:main");
  const current = await value.git("rev-parse", "HEAD");
  const original = GitObjects.prototype.tree;
  let slow = false;
  spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, oid) {
    return Effect.gen({ self: this }, function* () {
      if (slow) yield* Effect.sleep(30_000);
      return yield* original.call(this, oid);
    });
  });
  const exit = await Effect.runPromiseExit(
    Effect.provide(
      withRepository({ ...value.request, budgetMs: 1_500 }, (reader) =>
        Effect.gen(function* () {
          yield* reader.revision({ commit: current });
          slow = true;
          const warm = yield* reader.revision({ commit: value.commit });
          yield* warm.readTree(warm.version.tree);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
  expect(timeoutMessage(exit)).toContain("Source read");
  expect(timeoutMessage(exit)).not.toContain("Git fetch");
}, 15000);

test("online and offline revision views never share acquisition permission", async () => {
  const child = value.entries.find((entry) => entry.path === "skills/skill-0")!.sha;
  const blob = value.entries.find((entry) => entry.path === "skills/skill-0/SKILL.md")!.sha;
  await rm(value.directory, { recursive: true });
  await cp(join(value.work, ".git"), value.directory, { recursive: true });
  for (const oid of [child, blob])
    await rm(join(value.directory, "objects", oid.slice(0, 2), oid.slice(2)));
  const metadata = spyOn(GitTransfer.prototype, "metadata");
  const contents = spyOn(GitTransfer.prototype, "blobs");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const online = yield* repository.revision({ commit: value.commit });
          const offline = (yield* repository.revision({ commit: value.commit, offline: true }))!;
          expect(failureTag(yield* Effect.exit(offline.readTree(child)))).toBe(
            "PROVIDER_INTEGRITY_FAILED",
          );
          expect(failureTag(yield* Effect.exit(offline.blobs([blob])))).toBe(
            "PROVIDER_INTEGRITY_FAILED",
          );
          expect(metadata).not.toHaveBeenCalled();
          expect(contents).not.toHaveBeenCalled();
          expect((yield* online.readTree(child)).some((entry) => entry.path === "SKILL.md")).toBe(
            true,
          );
          expect((yield* online.blobs([blob])).has(blob)).toBe(true);
          // The offline view can observe newly present bytes, but never fetch them itself.
          expect((yield* offline.blobs([blob])).has(blob)).toBe(true);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(metadata).toHaveBeenCalledTimes(1);
  expect(contents).toHaveBeenCalledTimes(1);
});

test("a missing historical tree repairs only its owning commit, not the current revision", async () => {
  const child = value.entries.find((entry) => entry.path === "skills/skill-0")!.sha;
  await writeFile(join(value.work, "skills/skill-0/SKILL.md"), "replacement marker");
  await value.git("add", ".");
  await value.git("commit", "-m", "changed target");
  await value.git("push", value.bare, "HEAD:main");
  const current = await value.git("rev-parse", "HEAD");
  await Effect.runPromise(
    Effect.provide(
      compareSource(value.context, value.evidence, { commit: current }),
      layer(value.bare),
    ),
  );
  await rm(value.directory, { recursive: true });
  await cp(join(value.work, ".git"), value.directory, { recursive: true });
  await rm(join(value.directory, "objects", child.slice(0, 2), child.slice(2)));
  const metadata = spyOn(GitTransfer.prototype, "metadata");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const latest = yield* repository.revision({ commit: current });
          const old = yield* repository.revision({ commit: value.commit });
          yield* old.readTree(child);
          expect(latest.version.commit).toBe(current);
          expect(old.version.commit).toBe(value.commit);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(metadata.mock.calls.map(([commit]) => commit)).toEqual([value.commit]);
});

test("concurrent overlapping content requests share one missing-object batch", async () => {
  const ids = value.entries
    .filter((entry) => entry.path.endsWith("SKILL.md"))
    .map((entry) => entry.sha);
  const transfer = spyOn(GitTransfer.prototype, "blobs");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          const results = yield* Effect.all(
            [version.blobs(ids.slice(0, 4)), version.blobs(ids.slice(2, 6))],
            { concurrency: "unbounded" },
          );
          expect(results.map((result) => result.size)).toEqual([4, 4]);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(new Set(transfer.mock.calls[0]![0])).toEqual(new Set(ids.slice(0, 6)));
});

test("one transfer queue serializes revision acquisition with content batches", async () => {
  const original = GitTransfer.prototype.blobs;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writing = false;
  const events: string[] = [];
  spyOn(GitTransfer.prototype, "blobs").mockImplementation(function (this: GitTransfer, ids) {
    return Effect.gen({ self: this }, function* () {
      writing = true;
      events.push("content-start");
      entered();
      return yield* Effect.promise(() => blocked)
        .pipe(Effect.andThen(original.call(this, ids)))
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              writing = false;
              events.push("content-end");
            }),
          ),
        );
    });
  });
  const metadata = GitTransfer.prototype.metadata;
  spyOn(GitTransfer.prototype, "metadata").mockImplementation(function (this: GitTransfer, commit) {
    return Effect.gen({ self: this }, function* () {
      events.push("metadata-start");
      expect(writing).toBe(false);
      return yield* metadata.call(this, commit);
    });
  });
  await writeFile(join(value.work, "new.txt"), "second commit");
  await value.git("add", ".");
  await value.git("commit", "-m", "new revision");
  await value.git("push", value.bare, "HEAD:main");
  const commit = await value.git("rev-parse", "HEAD");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const view = yield* repository.revision({ commit: value.commit });
          const blob = value.entries.find((entry) => entry.path.endsWith("SKILL.md"))!.sha;
          const content = yield* Effect.forkChild(view.blobs([blob]));
          yield* Effect.promise(() => started);
          const revision = yield* Effect.forkChild(repository.revision({ commit }));
          release();
          expect(Exit.isSuccess(yield* Fiber.await(content))).toBe(true);
          expect(Exit.isSuccess(yield* Fiber.await(revision))).toBe(true);
        }),
      ),
      layer(value.bare),
    ),
  );
  // Serialization proof: metadata for the other revision starts only after the
  // held content batch finishes, and the overlap attempt really happened.
  expect(events).toEqual(["content-start", "content-end", "metadata-start"]);
});

test("warm reads neither rewrite the index nor rescan origins; due maintenance remains automatic", async () => {
  const path = join(value.directory, "../cache.json");
  const bytes = await readFile(path, "utf8");
  const scan = spyOn(fs, "readdir");
  const write = spyOn(files, "writeAtomic");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          yield* version.readTree(version.version.tree);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(await readFile(path, "utf8")).toBe(bytes);
  expect(write.mock.calls.filter(([path]) => String(path).endsWith("cache.json"))).toHaveLength(0);
  expect(scan.mock.calls.filter(([path]) => String(path).endsWith("/origins"))).toHaveLength(0);
  const stamp = join(process.env.SKCTL_SOURCE_CACHE_DIR!, "maintained");
  await utimes(stamp, 1, 1);
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          yield* repository.revision({ commit: value.commit });
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(scan.mock.calls.filter(([path]) => String(path).endsWith("/origins"))).toHaveLength(1);
});

test("a failed index flush never masks the original operation failure, but new facts must persist before success", async () => {
  const original = files.writeAtomic;
  spyOn(files, "writeAtomic").mockImplementation((path, bytes) => {
    if (String(path).endsWith("cache.json"))
      return Effect.fail(new WriteFailed({ message: "index flush failed" }));
    return original(path, bytes);
  });
  const primary = new ConfigInvalid({ message: "original callback failure" });
  const failed = await Effect.runPromiseExit(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          yield* repository.revision({ current: true });
          return yield* Effect.fail(primary);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(Option.getOrNull(Cause.findErrorOption(failureOf(failed)))).toBe(primary);
  const flush = await Effect.runPromiseExit(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          yield* repository.revision({ current: true });
        }),
      ),
      layer(value.bare),
    ),
  );
  expect((Option.getOrNull(Cause.findErrorOption(failureOf(flush))) as Error)?.message).toBe(
    "index flush failed",
  );
});

test("timestamp maintenance failure does not turn a successful cached read into a content error", async () => {
  const path = join(value.directory, "../cache.json");
  const index = JSON.parse(await readFile(path, "utf8"));
  index.lastUsedAt -= 120_000;
  await writeFile(path, JSON.stringify(index));
  const original = files.writeAtomic;
  spyOn(files, "writeAtomic").mockImplementation((path, bytes) => {
    if (String(path).endsWith("cache.json"))
      return Effect.fail(new WriteFailed({ message: "touch failed" }));
    return original(path, bytes);
  });
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          expect(version.version.commit).toBe(value.commit);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(JSON.parse(await readFile(path, "utf8")).lastUsedAt).toBe(index.lastUsedAt);
});

test("a callback failure drains every already-owned read before releasing its repository", async () => {
  const original = GitObjects.prototype.tree;
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let useExited!: () => void;
  const useDone = new Promise<void>((resolve) => {
    useExited = resolve;
  });
  let gate = false;
  const events: string[] = [];
  spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, id) {
    return Effect.gen({ self: this }, function* () {
      if (gate) {
        gate = false;
        events.push("read-start");
        entered();
        yield* Effect.promise(() => held).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              events.push("read-end");
            }),
          ),
        );
      }
      return yield* original.call(this, id);
    });
  });
  const failure = new ConfigInvalid({ message: "callback failed" });
  let settled = false;
  const fiber = Effect.runFork(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          gate = true;
          yield* Effect.forkChild(version.readTree(version.version.tree));
          yield* Effect.promise(() => started);
          return yield* Effect.fail(failure);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              events.push("use-exited");
              useExited();
            }),
          ),
        ),
      ),
      layer(value.bare),
    ),
  );
  // Fiber completion is observed from the host; settlement is the event that
  // must order after the drained read, not a timing assumption.
  void Effect.runPromise(Fiber.await(fiber)).then(() => {
    settled = true;
    events.push("settled");
  });
  await useDone;
  // With the drain in place the operation cannot complete before the held
  // read is released; yield the loop so a broken implementation can expose
  // itself without any timing dependency in the passing path.
  for (let index = 0; index < 40 && !settled; index++) await new Promise(setImmediate);
  expect(events).toEqual(["read-start", "use-exited"]);
  expect(settled).toBe(false);
  release();
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Option.getOrNull(Cause.findErrorOption(failureOf(exit)))).toBe(failure);
  expect(events).toEqual(["read-start", "use-exited", "read-end", "settled"]);
});

// Library take-over proofs (source-api.md 行为证明清单): revision repair
// dedupe is Effect Cache — shared failure reuse inside one operation, retry in
// the next, and one waiter's interruption never cancelling the shared lookup.
//
// Lookup tests use real pushed commits that exist upstream but were never
// acquired by this cache: a fabricated commit identity would leave negotiation
// behavior (advertised-object refusal versus ordinary unreachability) untested
// and cannot be used with a working transport at all.
const freshCommit = async (marker: string) => {
  await writeFile(join(value.work, marker), `${marker} ${crypto.randomUUID()}`);
  await value.git("add", ".");
  await value.git("commit", "-m", marker);
  await value.git("push", value.bare, "HEAD:main");
  return value.git("rev-parse", "HEAD");
};

test("one operation shares a failed revision acquisition and the next operation retries it", async () => {
  const metadata = spyOn(GitTransfer.prototype, "metadata");
  const commit = await freshCommit("unreachable-lookup");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const exits = yield* Effect.all(
            [
              Effect.exit(repository.revision({ commit })),
              Effect.exit(repository.revision({ commit })),
            ],
            { concurrency: "unbounded" },
          );
          expect(exits.every((exit) => failureTag(exit) === "PROVIDER_UNAVAILABLE")).toBe(true);
          // Within this operation the failed lookup is the shared one.
          expect(metadata.mock.calls.filter(([target]) => target === commit)).toHaveLength(1);
        }),
      ),
      layer("/unavailable"),
    ),
  );
  // The cached failure does not outlive the operation: a fresh operation transfers again.
  const retry = await Effect.runPromiseExit(
    Effect.provide(
      withRepository(value.request, (repository) => repository.revision({ commit })),
      layer("/unavailable"),
    ),
  );
  expect(failureTag(retry)).toBe("PROVIDER_UNAVAILABLE");
  expect(metadata.mock.calls.filter(([target]) => target === commit)).toHaveLength(2);
});

test("interrupting one shared-acquisition waiter never cancels the lookup or the other waiter", async () => {
  // Real upstream commit, never acquired: the lookup really runs and, once
  // released, really completes — a fabricated identity could never finish.
  const commit = await freshCommit("shared-lookup");
  let releaseLookup!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseLookup = resolve;
  });
  let enteredLookup!: () => void;
  const started = new Promise<void>((resolve) => {
    enteredLookup = resolve;
  });
  const original = GitTransfer.prototype.metadata;
  const metadata = spyOn(GitTransfer.prototype, "metadata").mockImplementation(
    function (this: GitTransfer, target) {
      return Effect.gen({ self: this }, function* () {
        if (target === commit) {
          enteredLookup();
          yield* Effect.promise(() => gate);
        }
        return yield* original.call(this, target);
      });
    },
  );
  // Observable join proof: revision repair reaches the shared lookup only
  // through Cache.get — warm() returns nothing for a commit this cache never
  // acquired, so each cold revision resolves through exactly one call. A
  // Supervisor reports fiber blocks synchronously inside the runtime, and
  // joining a fiber reports the joined fiber as blockedOn. The forked first
  // waiter's first block is its revision worker, and that worker's first
  // block is the shared lookup fiber, so following the two identities
  // captures the exact pending entry without any scheduler reasoning. A
  // waiter's registration on the entry — awaiters increment plus the
  // interruption cleanup — completes inside its activation strictly before
  // fiberJoin can suspend it, so a different fiber blocking on the same
  // lookup fiber is causal proof the second waiter already holds the entry.
  // Only then is the first waiter interrupted, and its cleanup can never
  // drain the refcount to zero.
  let firstFiber: object | undefined;
  let worker: object | undefined;
  let lookup: object | undefined;
  let resolveAttached!: () => void;
  const attached = new Promise<void>((resolve) => {
    resolveAttached = resolve;
  });
  const supervisor: Supervisor.Supervisor = {
    onStart: () => {},
    onEnd: () => {},
    onUnblock: () => {},
    onBlock: (fiber, blockedOn) => {
      if (fiber === firstFiber && worker === undefined && blockedOn !== undefined) {
        worker = blockedOn;
        return;
      }
      if (
        worker !== undefined &&
        lookup === undefined &&
        fiber === worker &&
        blockedOn !== undefined
      ) {
        lookup = blockedOn;
        return;
      }
      if (lookup !== undefined && fiber !== worker && fiber !== firstFiber && blockedOn === lookup)
        queueMicrotask(resolveAttached);
    },
  };
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.withSupervisor(
          Effect.gen(function* () {
            const first = yield* Effect.forkChild(repository.revision({ commit }));
            firstFiber = first;
            yield* Effect.promise(() => started);
            const second = yield* Effect.forkChild(repository.revision({ commit }));
            yield* Effect.promise(() => attached);
            yield* Fiber.interrupt(first);
            releaseLookup();
            const secondExit = yield* Fiber.await(second);
            expect(Exit.isSuccess(secondExit)).toBe(true);
            const firstExit = yield* Fiber.await(first);
            expect(Exit.isFailure(firstExit)).toBe(true);
            if (Exit.isFailure(firstExit))
              expect(Cause.hasInterruptsOnly(firstExit.cause)).toBe(true);
          }),
          supervisor,
        ),
      ),
      layer(value.bare),
    ),
  );
  expect(metadata.mock.calls.filter(([target]) => target === commit)).toHaveLength(1);
});

// Caller interruption settles inside the operation's finalization: the index
// write is decided and completed there, never as a delayed background write
// that could outlive the settled operation and race the next one.
test("interrupting an acquisition leaves no delayed index write behind", async () => {
  await freshCommit("cancel-publication");
  const writes: { settled: boolean; failed: boolean }[] = [];
  const original = files.writeAtomic;
  spyOn(files, "writeAtomic").mockImplementation((path, bytes) => {
    if (!String(path).endsWith("cache.json")) return original(path, bytes);
    const promise = Effect.runPromise(original(path, bytes));
    const write = { settled: false, failed: false };
    promise.then(
      () => {
        write.settled = true;
      },
      () => {
        write.settled = true;
        write.failed = true;
      },
    );
    writes.push(write);
    return Effect.promise(() => promise);
  });
  const fiber = Effect.runFork(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          yield* repository.revision({ current: true });
          yield* Effect.never;
        }),
      ),
      layer(value.bare),
    ),
  );
  for (let attempt = 0; attempt < 200 && writes.length === 0; attempt++) await Bun.sleep(5);
  await Effect.runPromise(Fiber.interrupt(fiber));
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
  const bytes = await readFile(join(value.directory, "../cache.json"), "utf8");
  // Every write the operation started must already be settled when the
  // operation settles; give the loop generous chances to expose a laggard.
  // Settlement is tracked from the moment each write starts: a Promise.race
  // against a non-promise value cannot observe an already-settled promise
  // because the plain value wins the race in the same microtask checkpoint.
  for (let round = 0; round < 50; round++) await new Promise(setImmediate);
  expect(writes.length).toBeGreaterThan(0);
  for (const write of writes) {
    expect(write.settled).toBe(true);
    expect(write.failed).toBe(false);
  }
  expect(await readFile(join(value.directory, "../cache.json"), "utf8")).toBe(bytes);
});

// The grouped resolver keys on maxBytes (source-api.md): two overlapping
// requests with different read limits must never share one transfer batch.
test("requests with different content limits never share one transfer batch", async () => {
  const small = value.entries.find((entry) => entry.path === "sizes/small.txt")!.sha;
  const big = value.entries.find((entry) => entry.path === "sizes/big.txt")!.sha;
  await rm(value.directory, { recursive: true });
  await cp(join(value.work, ".git"), value.directory, { recursive: true });
  for (const oid of [small, big])
    await rm(join(value.directory, "objects", oid.slice(0, 2), oid.slice(2)));
  const transfer = spyOn(GitTransfer.prototype, "blobs");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          const results = yield* Effect.all(
            [version.blobs([small], 1_000_000), version.blobs([big], 1_000_001)],
            { concurrency: "unbounded" },
          );
          expect(results[0].has(small)).toBe(true);
          expect(results[1].has(big)).toBe(true);
        }),
      ),
      layer(value.bare),
    ),
  );
  expect(transfer).toHaveBeenCalledTimes(2);
  expect(
    transfer.mock.calls
      .map(([ids]) => ids)
      .flat()
      .sort(),
  ).toEqual([big, small].sort());
});

// An over-limit entry fails its own request inside the batch resolver; the
// same batch's within-limit requests still complete from the transfer.
test("one over-limit entry does not fail the other requests in its batch", async () => {
  const small = value.entries.find((entry) => entry.path === "sizes/small.txt")!.sha;
  const big = value.entries.find((entry) => entry.path === "sizes/big.txt")!.sha;
  const limit = value.entries.find((entry) => entry.path === "sizes/small.txt")!.size! + 1;
  await rm(value.directory, { recursive: true });
  await cp(join(value.work, ".git"), value.directory, { recursive: true });
  for (const oid of [small, big])
    await rm(join(value.directory, "objects", oid.slice(0, 2), oid.slice(2)));
  const transfer = spyOn(GitTransfer.prototype, "blobs");
  await Effect.runPromise(
    Effect.provide(
      withRepository(value.request, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ commit: value.commit });
          const [oversized, legitimate] = yield* Effect.all(
            [Effect.exit(version.blobs([big], limit)), Effect.exit(version.blobs([small], limit))],
            { concurrency: "unbounded" },
          );
          expect(failureTag(oversized)).toBe("TEXT_TOO_LARGE");
          expect(Exit.isSuccess(legitimate)).toBe(true);
          if (Exit.isSuccess(legitimate)) expect(legitimate.value.has(small)).toBe(true);
        }),
      ),
      layer(value.bare),
    ),
  );
  // The batch ran exactly one transfer for both callers: their grouping into
  // a single batch is what makes the per-entry outcome meaningful.
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(new Set(transfer.mock.calls[0]![0])).toEqual(new Set([small, big]));
});
