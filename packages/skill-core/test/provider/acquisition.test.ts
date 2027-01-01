import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { withRepository } from "../../src/source/service/remote/cache";
import { GitTransfer } from "../../src/source/service/remote/git";
import { GitObjects } from "../../src/source/service/remote/objects";
import { makeSourceOperation } from "../../src/source/service/remote/network";
import { skillTree, sourceTree } from "../../src/source/service/skills";
import { publicFailure } from "../../src/errors";
import { runProcess } from "../../src/runtime/process";
import { environmentLayer } from "../../src/runtime/environment";
import { createExecutableFixture } from "../executable-fixture";
import { repositoryFixture, serveRepository } from "./repository-fixture";

let root: string, saved: string | undefined;
const roots: string[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skctl-acquisition-"));
  saved = process.env.SKCTL_SOURCE_CACHE_DIR;
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
});
afterEach(async () => {
  if (saved === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
  else process.env.SKCTL_SOURCE_CACHE_DIR = saved;
  for (const path of [root, ...roots.splice(0)]) await rm(path, { recursive: true, force: true });
});
const request = {
  origin: "https://example.test/acquisition.git",
  kind: "git" as const,
  ref: "main",
};

const layer = (env: { sourceTransport?: () => string; githubApiBaseUrl?: string } = {}) =>
  Layer.merge(environmentLayer({ cwd: "/", ...env }), BunServices.layer);

const run = <A, E>(program: Effect.Effect<A, E, never>) => Effect.runPromise(program);

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;

test("exact tree inspection is literal, scoped and cached; inspecting an old revision cannot repin content", async () => {
  const value = await repositoryFixture({
    "SKILL.md": "outside boundary",
    "source/literal [*]: root/SKILL.md": "old",
    "source/shadow/SKILL.md": "malformed ancestor",
    "source/shadow/child/SKILL.md": "child",
    "unrelated/unsafe": "not requested",
  });
  roots.push(value.root);
  const oldTree = await value.git("rev-parse", "HEAD:source/literal [*]: root");
  await writeFile(join(value.work, "source", "literal [*]: root", "SKILL.md"), "new");
  await value.git("add", ".");
  await value.git("commit", "-m", "new");
  const current = await value.git("rev-parse", "HEAD"),
    tree = await value.git("rev-parse", "HEAD:source/literal [*]: root");
  const marker = await value.git("rev-parse", "HEAD:source/literal [*]: root/SKILL.md");
  await value.git("push", value.bare, "HEAD:main");
  await run(
    Effect.provide(
      withRepository(request, (reader) =>
        Effect.gen(function* () {
          const version = yield* reader.revision({ commit: current });
          const boundary = yield* sourceTree(version, "source");
          expect(
            yield* Effect.all(
              ["literal [*]: root", "shadow/child", "missing", ""].map((path) =>
                skillTree(version, boundary, path),
              ),
              { concurrency: "unbounded" },
            ),
          ).toEqual([tree, undefined, undefined, undefined]);
          const old = yield* reader.revision({ commit: value.commit });
          const oldBoundary = yield* sourceTree(old, "source");
          expect(yield* skillTree(old, oldBoundary, "literal [*]: root")).toBe(oldTree);
          expect(yield* skillTree(old, oldBoundary, "literal [*]: root")).toBe(oldTree);
          expect(Buffer.from((yield* version.blobs([marker])).get(marker)!).toString()).toBe("new");
          expect((yield* reader.revision({ commit: current })).version.commit).toBe(current);
        }),
      ),
      layer({ sourceTransport: () => value.bare }),
    ),
  );
});

test("one ref advertisement acquires no content and peeled annotated tags win", async () => {
  const executable = await createExecutableFixture(),
    previous = process.env.PATH;
  roots.push(executable);
  const log = join(root, "commands"),
    commit = "b".repeat(40);
  await mkdir(join(executable, "bin"));
  await writeFile(
    join(executable, "bin", "git"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\ncase " $* " in
*' ls-remote '*) printf '%s\\trefs/tags/release\\n%s\\trefs/tags/release^{}\\n' '${"a".repeat(40)}' '${commit}';;
*) exit 1;; esac\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${executable}/bin:${previous}`;
  try {
    await run(
      Effect.provide(
        Effect.gen(function* () {
          const operation = yield* makeSourceOperation({ source: "ref" });
          const transfer = new GitTransfer(
            request.origin,
            new GitObjects(join(root, "objects.git")),
            operation,
          );
          expect(yield* transfer.resolve("release")).toBe(commit);
        }),
        BunServices.layer,
      ),
    );
    const commands = await readFile(log, "utf8");
    expect(commands.match(/ls-remote/g)).toHaveLength(1);
    expect(commands).not.toContain(" fetch ");
  } finally {
    process.env.PATH = previous;
  }
});

test.skipIf(!Bun.semver.satisfies(Bun.version, ">=1.4.3"))(
  "GitHub explicit proxy reaches the actual HTTP client",
  async () => {
    const value = await repositoryFixture();
    roots.push(value.root);
    const api = serveRepository(value);
    try {
      await run(
        Effect.provide(
          withRepository(
            {
              origin: "https://github.com/acme/skills",
              kind: "github",
              ref: value.commit,
              proxy: api.server.url.toString(),
              budgetMs: 1000,
            },
            (reader) =>
              Effect.gen(function* () {
                expect((yield* reader.revision({ commit: value.commit })).version.tree).toBe(
                  value.tree,
                );
              }),
          ),
          layer({ githubApiBaseUrl: "http://unresolvable.invalid" }),
        ),
      );
      expect(api.requests).toHaveLength(2);
    } finally {
      await api.server.stop(true);
    }
  },
);

test("GitHub timeout never falls back or renews the operation budget", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Promise<Response>(() => {}),
  });
  try {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withRepository(
          {
            origin: "https://github.com/acme/skills",
            kind: "github",
            ref: "main",
            budgetMs: 30,
          },
          (reader) => reader.revision({ current: true }),
        ),
        layer({
          githubApiBaseUrl: server.url.toString(),
          sourceTransport: () => "/nonexistent-fallback",
        }),
      ),
    );
    expect(failureTag(exit)).toBe("PROVIDER_TIMEOUT");
  } finally {
    await server.stop(true);
  }
});

test("owned process-group escalation continues after leader exit while its descendant holds pipes", async () => {
  const pidFile = join(root, "pid"),
    ready = join(root, "ready");
  const fiber = Effect.runFork(
    Effect.provide(
      runProcess({
        cmd: [
          "/bin/sh",
          "-c",
          `trap 'exit 0' TERM; /bin/sh -c 'trap "" TERM; echo $$ > "${pidFile}"; : > "${ready}"; while :; do sleep 1; done' & wait`,
        ],
      }),
      BunServices.layer,
    ),
  );
  try {
    for (let attempt = 0; attempt < 100 && !(await Bun.file(ready).exists()); attempt++)
      await Bun.sleep(10);
    expect(await Bun.file(ready).exists()).toBe(true);
    const started = performance.now();
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(performance.now() - started).toBeLessThan(1500);
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(publicFailure(exit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    }
    const pid = Number(await readFile(pidFile, "utf8"));
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    expect(!stat || /^\d+ \(.*\) Z /u.test(stat)).toBe(true);
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber));
  }
});

test("GitHub tree inspection shares cached revision trees without sibling blob requests", async () => {
  const value = await repositoryFixture({
    "SKILL.md": "outside boundary",
    "source/literal [*]: root/SKILL.md": "marker",
    "source/unrelated/file": "unread",
  });
  roots.push(value.root);
  const old = "1".repeat(40);
  const api = serveRepository(value, (request) =>
    new URL(request.url).pathname.endsWith(`/commits/${old}`)
      ? Response.json({ sha: old, commit: { tree: { sha: value.tree } } })
      : undefined,
  );
  try {
    const tree = await value.git("rev-parse", "HEAD:source/literal [*]: root");
    await run(
      Effect.provide(
        withRepository(
          {
            origin: "https://github.com/acme/skills",
            kind: "github",
            ref: "main",
          },
          (reader) =>
            Effect.gen(function* () {
              const current = yield* reader.revision({ commit: value.commit });
              const boundary = yield* sourceTree(current, "source");
              expect(yield* skillTree(current, boundary, "literal [*]: root")).toBe(tree);
              expect(yield* skillTree(current, boundary, "missing")).toBeUndefined();
              const previous = yield* reader.revision({ commit: old });
              expect(previous.version.tree).toBe(current.version.tree);
              const before = api.requests.slice();
              yield* reader.revision({ commit: old });
              expect(api.requests).toEqual(before);
              expect(api.requests.filter((path) => path.includes("/git/trees/"))).toHaveLength(1);
              expect(api.requests.some((path) => path.includes("/git/blobs/"))).toBe(false);
            }),
        ),
        layer({ githubApiBaseUrl: api.server.url.toString() }),
      ),
    );
  } finally {
    await api.server.stop(true);
  }
});
