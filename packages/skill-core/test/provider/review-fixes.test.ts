import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { systemError } from "effect/PlatformError";
import * as BunServices from "@effect/platform-bun/BunServices";
import { discoverSource, withPreparedSkills } from "../../src/source/service";
import { withRepository } from "../../src/source/service/remote/cache";
import type { Repository, RepositoryReader } from "../../src/source/service/remote/types";
import type { TreeObject } from "isomorphic-git";
import { GitHubTransfer } from "../../src/source/service/remote/github";
import { GitObjects } from "../../src/source/service/remote/objects";
import { makeSourceOperation } from "../../src/source/service/remote/network";
import { skillTree, candidateMarkers } from "../../src/source/service/skills";
import { environmentLayer } from "../../src/runtime/environment";
import { runProcess } from "../../src/runtime/process";
import { publicFailure } from "../../src/errors";
import { createExecutableFixture } from "../executable-fixture";
import { repositoryFixture, serveRepository } from "./repository-fixture";

let root: string, saved: Record<string, string | undefined>, roots: string[];
beforeEach(async () => {
  saved = Object.fromEntries(
    ["PATH", "GITHUB_TOKEN", "GH_TOKEN", "SKCTL_SOURCE_CACHE_DIR"].map((key) => [
      key,
      process.env[key],
    ]),
  );
  root = await mkdtemp(join(tmpdir(), "skctl-review-"));
  roots = [root];
  process.env.SKCTL_SOURCE_CACHE_DIR = join(root, "cache");
});
afterEach(async () => {
  mock.restore();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const path of roots) await rm(path, { recursive: true, force: true });
});
const origin = "https://github.com/acme/skills";
const binding = {
  id: "reviewed",
  kind: "github" as const,
  origin,
  root: "",
  ref: "main",
  selectors: [],
  provenance: { level: "project" as const },
};
async function fixture(files?: Readonly<Record<string, string>>) {
  const value = await repositoryFixture(files);
  roots.push(value.root);
  return value;
}

const layer = (env: { githubApiBaseUrl?: string; sourceTransport?: () => string | undefined }) =>
  Layer.merge(environmentLayer({ cwd: "/", ...env }), BunServices.layer);

const failureTag = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return undefined;
  const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return failure instanceof Error && "_tag" in failure && typeof failure._tag === "string"
    ? failure._tag
    : undefined;
};

/** Wraps the real spawner so matching commands drain a delayed failing stdout. */
const failingSpawner = (needle: string, secret: string) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const base = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) =>
        Effect.map(base.spawn(command), (handle) => {
          const args = command._tag === "StandardCommand" ? command.args.map(String) : [];
          if (!args.some((arg) => arg.includes(needle))) return handle;
          return {
            ...handle,
            stdout: Stream.fromEffect(
              Effect.andThen(
                Effect.sleep(40),
                Effect.fail(
                  systemError({
                    _tag: "Unknown",
                    module: "ChildProcess",
                    method: "spawn.stdout",
                    description: `nested pipe drain failed; token=${secret}`,
                  }),
                ),
              ),
            ),
          };
        }),
      );
    }),
  ).pipe(Layer.provide(BunServices.layer));

test("unsafe resource names do not block metadata checks; blob reuse and interrupted cache reads stay correct", async () => {
  const value = await fixture({
    "SKILL.md": "---\nname: reviewed\ndescription: Reviewed\n---\n",
    "notes\\draft.txt": "unsafe resource",
  });
  const api = serveRepository(value);
  const remote = { origin, kind: "github" as const, ref: "main" };
  try {
    await Effect.runPromise(
      Effect.provide(
        withRepository(remote, (repository) =>
          Effect.gen(function* () {
            const version = yield* repository.revision({ commit: value.commit });
            expect(yield* skillTree(version, version.version.tree, "")).toBe(version.version.tree);
            const marker = (yield* version.readTree(version.version.tree)).find(
              (entry) => entry.path === "SKILL.md",
            )!;
            yield* version.blobs([marker.oid]);
            yield* version.blobs([marker.oid]);
            expect(api.requests.filter((path) => path.includes("/blobs/"))).toHaveLength(1);
            // A cancelled in-flight read exits as a pure interrupt and never
            // poisons the operation's other readers.
            const original = GitObjects.prototype.blobs;
            let hold = false;
            spyOn(GitObjects.prototype, "blobs").mockImplementation(
              function (this: GitObjects, ids, maxBytes) {
                return Effect.gen({ self: this }, function* () {
                  if (hold) yield* Effect.sleep(5_000);
                  return yield* original.call(this, ids, maxBytes);
                });
              },
            );
            hold = true;
            const pending = yield* Effect.forkChild(version.blobs([marker.oid]));
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(pending);
            const interrupted = yield* Fiber.await(pending);
            expect(Exit.isFailure(interrupted)).toBe(true);
            if (Exit.isFailure(interrupted))
              expect(Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
            hold = false;
            expect((yield* version.blobs([marker.oid])).has(marker.oid)).toBe(true);
          }),
        ),
        layer({ githubApiBaseUrl: api.server.url.toString() }),
      ),
    );
    const prepared = await Effect.runPromiseExit(
      Effect.provide(
        withPreparedSkills({ binding }, [""], value.commit, () => Effect.void),
        layer({ githubApiBaseUrl: api.server.url.toString() }),
      ),
    );
    expect(failureTag(prepared)).toBe("INVALID_RESOURCE_PATH");
  } finally {
    await api.server.stop(true);
  }
});

test("GitHub interruption during blob acquisition releases the lock, preserves valid metadata and permits a clean retry", async () => {
  // Blob responses hang only while the gate holds: the first acquisition is
  // genuinely in flight when interrupted. The retry must observe real traffic,
  // so the gate opens before it and later blob requests follow the fixture.
  let blobsHang = true;
  const value = await fixture(),
    api = serveRepository(value, (request) =>
      blobsHang && new URL(request.url).pathname.includes("/blobs/")
        ? new Response(new ReadableStream({ start() {} }))
        : undefined,
    );
  const context = { binding };
  const env = layer({ githubApiBaseUrl: api.server.url.toString() });
  const fiber = Effect.runFork(Effect.provide(discoverSource(context), env));
  try {
    for (
      let attempt = 0;
      attempt < 200 && !api.requests.some((path) => path.includes("/blobs/"));
      attempt++
    )
      await Bun.sleep(5);
    expect(api.requests.some((path) => path.includes("/blobs/"))).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(publicFailure(exit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    }
    // The interrupted attempt is exactly one blob request. Only the first
    // stream hangs, so the count before opening the gate proves the attempt
    // never silently retried inside the cancelled operation.
    const interruptedBlobs = api.requests.filter((path) => path.includes("/blobs/")).length;
    blobsHang = false;
    // A clean retry reuses the already-published metadata exactly once.
    const retry = await Effect.runPromise(Effect.provide(discoverSource(context), env));
    expect(retry.candidates).toHaveLength(1);
    expect(api.requests.filter((path) => path.includes("/trees/"))).toHaveLength(1);
    // Candidates require the marker content, so a successful retry must have
    // completed real blob traffic beyond the interrupted attempt.
    expect(api.requests.filter((path) => path.includes("/blobs/")).length).toBeGreaterThan(
      interruptedBlobs,
    );
    expect(await readdir(join(root, "cache", "locks"))).toEqual([]);
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    await api.server.stop(true);
  }
});

test("interrupted warmed tree reads cancel the operation and marker acquisition cannot swallow its deadline", async () => {
  const value = await fixture(),
    api = serveRepository(value, (request) =>
      new URL(request.url).pathname.includes("/blobs/")
        ? new Response(new ReadableStream({ start() {} }))
        : undefined,
    );
  const remote = { origin, kind: "github" as const, ref: "main" };
  const env = layer({ githubApiBaseUrl: api.server.url.toString() });
  try {
    // Handshake gate: the first object-tree read signals its entry and then
    // parks inside the real cache read path. Interrupting there is a genuine
    // mid-read cancellation rather than a race against the fiber's phase, so
    // the entry count is deterministic: exactly one read is ever in flight.
    const original = GitObjects.prototype.tree;
    const inflight = await Effect.runPromise(Deferred.make<void>()),
      gate = await Effect.runPromise(Deferred.make<void>());
    let entered = 0;
    spyOn(GitObjects.prototype, "tree").mockImplementation(function (this: GitObjects, oid) {
      return Effect.gen({ self: this }, function* () {
        ++entered;
        if (entered === 1) {
          yield* Deferred.succeed(inflight, undefined);
          yield* Deferred.await(gate);
        }
        return yield* original.call(this, oid);
      });
    });
    const fiber = Effect.runFork(
      Effect.provide(
        withRepository(remote, (repository) =>
          Effect.gen(function* () {
            const version = yield* repository.revision({ commit: value.commit });
            yield* version.readTree(version.version.tree);
            yield* Effect.never;
          }),
        ),
        env,
      ),
    );
    await Effect.runPromise(Deferred.await(inflight));
    expect(entered).toBe(1);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(publicFailure(exit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    }
    mock.restore();
    const timed = await Effect.runPromiseExit(
      Effect.provide(
        withRepository({ ...remote, budgetMs: 80 }, (repository) =>
          Effect.gen(function* () {
            const version = yield* repository.revision({ commit: value.commit });
            const markers = yield* candidateMarkers(version, version.version.tree);
            yield* version.blobs(markers.map((entry) => entry.oid));
          }),
        ),
        env,
      ),
    );
    expect(failureTag(timed)).toBe("PROVIDER_TIMEOUT");
  } finally {
    await api.server.stop(true);
  }
});

test("discovery ignores OTHER_SKILL.md rather than inventing or shadowing a Root", async () => {
  const value = await fixture({
      "OTHER_SKILL.md": "---\nname: not-a-skill\ndescription: Other\n---\n",
    }),
    api = serveRepository(value);
  try {
    expect(
      (
        await Effect.runPromise(
          Effect.provide(
            discoverSource({ binding }),
            layer({ githubApiBaseUrl: api.server.url.toString() }),
          ),
        )
      ).candidates,
    ).toEqual([]);
    expect(api.requests.some((path) => path.includes("/blobs/"))).toBe(false);
  } finally {
    await api.server.stop(true);
  }
});

test.each([false, true])(
  "owned interruption stops a pipe-closed descendant; failed drain precedence = %s",
  async (failDrain) => {
    const pidFile = join(root, "pid");
    const termFile = join(root, "term");
    const token = `drain-${Math.random().toString(36).slice(2)}`;
    const process = runProcess({
      cmd: [
        "/bin/sh",
        "-c",
        `trap 'exit 0' TERM; /bin/sh -c 'trap ": > \\"${termFile}\\"" TERM; echo $$ > "${pidFile}"; exec >/dev/null 2>&1; while :; do sleep 1; done' & wait`,
        ...(failDrain ? [token] : []),
      ],
    });
    const fiber = Effect.runFork(
      Effect.provide(
        process,
        failDrain ? failingSpawner(token, `${token}-secret`) : BunServices.layer,
      ),
    );
    try {
      for (let i = 0; i < 100 && !(await Bun.file(pidFile).exists()); i++) await Bun.sleep(10);
      expect(await Bun.file(pidFile).exists()).toBe(true);
      if (failDrain) {
        // Interrupt only after termination evidence exists. Before this fiber
        // is interrupted the only possible trigger for the SIGTERM trap is the
        // drain failure completing its deferred, so the drain failure is
        // guaranteed to have been recorded ahead of the interruption.
        for (let i = 0; i < 100 && !(await Bun.file(termFile).exists()); i++) await Bun.sleep(10);
        expect(await Bun.file(termFile).exists()).toBe(true);
      }
      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = publicFailure(exit.cause);
        if (failDrain) {
          expect(failure.code).toBe("CLEANUP_FAILED");
          expect(failure.message).toContain("pipe drain failed");
          expect(Cause.pretty(exit.cause)).not.toContain(`${token}-secret`);
        } else {
          expect(failure).toEqual({ code: "CANCELLED", message: "Operation cancelled" });
        }
      }
      const pid = Number(await readFile(pidFile, "utf8")),
        stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      expect(!stat || /^\d+ \(.*\) Z /u.test(stat)).toBe(true);
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    }
  },
);

test("enterprise credentials are host-specific; meta separates auth, unavailable capability and integrity", async () => {
  const executable = await createExecutableFixture();
  roots.push(executable);
  await mkdir(join(executable, "bin"));
  const invocation = join(root, "invocation");
  await writeFile(
    join(executable, "bin", "gh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${invocation}'\nprintf enterprise-token\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${executable}/bin:${saved.PATH}`;
  process.env.GH_TOKEN = "public-secret";
  process.env.GITHUB_TOKEN = "public-secret";
  for (const [status, body, code] of [
    [401, "not-json", "PROVIDER_AUTH_FAILED"],
    [403, "not-json", "PROVIDER_AUTH_FAILED"],
    [404, "not-json", undefined],
    [503, "not-json", undefined],
    [200, "{}", "PROVIDER_INTEGRITY_FAILED"],
    [200, '{"installed_version":"fixture"}', "success"],
  ] as const) {
    const seen: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: unknown,
      init?: RequestInit,
    ) => {
      expect(String(input instanceof Request ? input.url : input)).toBe(
        "https://enterprise.invalid/api/v3/meta",
      );
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch);
    try {
      const create = Effect.gen(function* () {
        const operation = yield* makeSourceOperation({ source: "enterprise" });
        return yield* GitHubTransfer.create(
          "https://enterprise.invalid/acme/skills",
          new GitObjects(join(root, "objects.git")),
          operation,
        );
      });
      if (code === "success") {
        const transfer = await Effect.runPromise(Effect.provide(create, BunServices.layer));
        expect(transfer).toBeInstanceOf(GitHubTransfer);
      } else if (code) {
        const exit = await Effect.runPromiseExit(Effect.provide(create, BunServices.layer));
        expect(failureTag(exit)).toBe(code);
      } else {
        expect(await Effect.runPromise(Effect.provide(create, BunServices.layer))).toBeUndefined();
      }
      expect(seen).toEqual(["token enterprise-token"]);
    } finally {
      fetchSpy.mockRestore();
    }
  }
  expect(
    (await readFile(invocation, "utf8"))
      .trim()
      .split("\n")
      .every((line) => line === "auth token --hostname enterprise.invalid"),
  ).toBe(true);
  // A credential executable that cannot spawn is a transport failure, not a
  // missing token: injection replaces the platform spawner since the child
  // process seam moved off Bun.spawn.
  const spawnDenied = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.succeed(
      ChildProcessSpawner.make(() =>
        Effect.fail(
          systemError({
            _tag: "Unknown",
            module: "ChildProcess",
            method: "spawn",
            description: "credential executable permission denied",
          }),
        ),
      ),
    ),
  );
  const denied = await Effect.runPromiseExit(
    Effect.provide(
      Effect.gen(function* () {
        const operation = yield* makeSourceOperation({ source: "enterprise" });
        return yield* GitHubTransfer.create(
          "https://enterprise.invalid/acme/skills",
          new GitObjects(join(root, "objects.git")),
          operation,
        );
      }),
      spawnDenied,
    ),
  );
  expect(failureTag(denied)).toBe("PROVIDER_UNAVAILABLE");
  if (Exit.isFailure(denied)) {
    const failure = Option.getOrNull(Cause.findErrorOption(denied.cause));
    expect(failure && "message" in failure ? String(failure.message) : "").toContain(
      "credentials startup",
    );
  }
});

test("actual body failures are sanitized and primary/fallback diagnostics do not emit secondary logs", async () => {
  const broken = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "content-length": "10000" });
    response.write('{"sha":');
    setTimeout(() => response.destroy(), 30);
  });
  await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve));
  try {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withRepository({ origin, kind: "github", ref: "main" }, (repository) =>
          repository.revision({ commit: "a".repeat(40) }),
        ),
        layer({ githubApiBaseUrl: `http://127.0.0.1:${(broken.address() as AddressInfo).port}` }),
      ),
    );
    expect(failureTag(exit)).toBe("PROVIDER_UNAVAILABLE");
    if (Exit.isFailure(exit)) {
      const failure = Option.getOrNull(Cause.findErrorOption(exit.cause));
      expect(failure && "message" in failure ? String(failure.message) : "").toContain("body");
    }
  } finally {
    broken.closeAllConnections();
    await new Promise<void>((resolve) => broken.close(() => resolve()));
  }
  const value = await fixture(),
    api = serveRepository(
      value,
      () =>
        new Response("unavailable", {
          status: 503,
          headers: {
            deprecation: "true",
            link: '<https://secret.invalid/?token=secondary-secret>; rel="deprecation"',
          },
        }),
    );
  const warn = spyOn(console, "warn");
  try {
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        discoverSource({ binding }),
        layer({
          githubApiBaseUrl: api.server.url.toString(),
          sourceTransport: () => "/unavailable",
        }),
      ),
    );
    expect(failureTag(exit)).toBe("PROVIDER_UNAVAILABLE");
    if (Exit.isFailure(exit)) {
      const failure = Option.getOrNull(Cause.findErrorOption(exit.cause));
      const message = failure && "message" in failure ? String(failure.message) : "";
      expect(message).toContain("GitHub");
      expect(message).toContain("Git");
      expect(message).not.toContain("secondary-secret");
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await api.server.stop(true);
  }
});

test("interrupting an in-flight API failure never admits fallback work", async () => {
  const value = await fixture();
  let ready!: () => void, finish!: () => void;
  const started = new Promise<void>((resolve) => {
      ready = resolve;
    }),
    release = new Promise<void>((resolve) => {
      finish = resolve;
    });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      ready();
      await release;
      return new Response("unavailable", { status: 503 });
    },
  });
  const fiber = Effect.runFork(
    Effect.provide(
      discoverSource({ binding }),
      layer({
        githubApiBaseUrl: server.url.toString(),
        sourceTransport: () => value.bare,
      }),
    ),
  );
  try {
    await started;
    await Effect.runPromise(Fiber.interrupt(fiber));
    finish();
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(publicFailure(exit.cause)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    }
    const key = new Bun.CryptoHasher("sha256").update(origin).digest("hex");
    expect(
      await readdir(join(root, "cache", "origins", key, "objects.git", "objects", "pack")),
    ).toEqual([]);
  } finally {
    finish();
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    await server.stop(true);
  }
});

test("cache handles cannot escape their scope and independent callers survive another caller's interruption", async () => {
  const value = await fixture(),
    api = serveRepository(value);
  let escaped: Repository | undefined;
  let escapedVersion: RepositoryReader | undefined;
  const remote = { origin, kind: "github" as const, ref: "main" };
  const env = layer({ githubApiBaseUrl: api.server.url.toString() });
  let cancelled: Fiber.Fiber<unknown, unknown> | undefined;
  let independent: Fiber.Fiber<TreeObject, unknown> | undefined;
  try {
    await Effect.runPromise(
      Effect.provide(
        withRepository(remote, (repository) =>
          Effect.gen(function* () {
            escaped = repository;
            escapedVersion = yield* repository.revision({ commit: value.commit });
          }),
        ),
        env,
      ),
    );
    const escapedRevision = await Effect.runPromiseExit(
      Effect.provide(escaped!.revision({ commit: value.commit }), env),
    );
    expect(Exit.isFailure(escapedRevision)).toBe(true);
    if (Exit.isFailure(escapedRevision))
      expect(publicFailure(escapedRevision.cause).code).toBe("INTERNAL");
    const escapedRead = await Effect.runPromiseExit(
      Effect.provide(escapedVersion!.readTree(value.tree), env),
    );
    expect(Exit.isFailure(escapedRead)).toBe(true);
    if (Exit.isFailure(escapedRead)) expect(publicFailure(escapedRead.cause).code).toBe("INTERNAL");
    // The cancelled caller parks inside its own repository session after
    // publishing readiness. Interrupting it there is a real interruption of
    // cache-owned work rather than a test-injected delay. The independent
    // caller starts only after that readiness, then shares the same cache.
    const inFlight = await Effect.runPromise(Deferred.make<void>());
    // The local keeps runFork's precise inference so awaiting it yields a
    // Cause of the operation's real error type; only the widened outer slot
    // feeds the finally interrupt, where any fiber is acceptable.
    const parked = Effect.runFork(
      Effect.provide(
        withRepository(remote, (repository) =>
          Effect.gen(function* () {
            yield* repository.revision({ commit: value.commit });
            yield* Deferred.succeed(inFlight, undefined);
            return yield* Effect.never;
          }),
        ),
        env,
      ),
    );
    cancelled = parked;
    await Effect.runPromise(Deferred.await(inFlight));
    independent = Effect.runFork(
      Effect.provide(
        withRepository(remote, (repository) =>
          Effect.gen(function* () {
            const version = yield* repository.revision({ commit: value.commit });
            return yield* version.readTree(version.version.tree);
          }),
        ),
        env,
      ),
    );
    await Effect.runPromise(Fiber.interrupt(parked));
    const cancelledExit = await Effect.runPromise(Fiber.await(parked));
    expect(Exit.isFailure(cancelledExit)).toBe(true);
    if (Exit.isFailure(cancelledExit))
      expect(publicFailure(cancelledExit.cause).code).toBe("CANCELLED");
    expect(await Effect.runPromise(Fiber.join(independent))).toHaveLength(1);
  } finally {
    if (cancelled) await Effect.runPromise(Fiber.interrupt(cancelled)).catch(() => {});
    if (independent) await Effect.runPromise(Fiber.interrupt(independent)).catch(() => {});
    await api.server.stop(true);
  }
});

test("interrupting a real Git metadata/ref child leaves the next caller usable and operations cancellable from the start", async () => {
  const value = await fixture(),
    executable = await createExecutableFixture();
  roots.push(executable);
  await mkdir(join(executable, "bin"));
  const ready = join(root, "ready"),
    block = join(root, "block");
  await writeFile(
    join(executable, "bin", "git"),
    `#!/bin/sh\nif [ -f '${block}' ]; then case " $* " in *' fetch '*|*' ls-remote '*) : > '${ready}'; trap '' TERM; while :; do sleep 1; done;; esac; fi\nexec /usr/bin/git "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${executable}/bin:${saved.PATH}`;
  const remote = { origin, kind: "git" as const, ref: "main" };
  const env = layer({ sourceTransport: () => value.bare });
  for (const target of [{ commit: value.commit }, { current: true }] as const) {
    await writeFile(block, "");
    const fiber = Effect.runFork(
      Effect.provide(
        withRepository(remote, (repository) => repository.revision(target)),
        env,
      ),
    );
    try {
      for (let i = 0; i < 100 && !(await Bun.file(ready).exists()); i++) await Bun.sleep(10);
      expect(await Bun.file(ready).exists()).toBe(true);
      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(publicFailure(exit.cause)).toEqual({
          code: "CANCELLED",
          message: "Operation cancelled",
        });
      }
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
      await rm(block);
      await rm(ready, { force: true });
    }
  }
  await Effect.runPromise(
    Effect.provide(
      withRepository(remote, (repository) =>
        Effect.gen(function* () {
          const version = yield* repository.revision({ current: true });
          expect((yield* version.readTree(version.version.tree)).length).toBe(1);
        }),
      ),
      env,
    ),
  );
  // An operation interrupted before any child starts still performs no work.
  const preempted = Effect.runFork(
    Effect.provide(
      withRepository(remote, (repository) => repository.revision({ current: true })),
      env,
    ),
  );
  await Effect.runPromise(Fiber.interrupt(preempted));
  const preemptedExit = await Effect.runPromise(Fiber.await(preempted));
  expect(Exit.isFailure(preemptedExit)).toBe(true);
  if (Exit.isFailure(preemptedExit))
    expect(publicFailure(preemptedExit.cause)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
});

test("nested fallback preserves a real pipe-drain failure ahead of interruption and sanitizes it", async () => {
  const value = await fixture(),
    api = serveRepository(value, () => new Response("unavailable", { status: 503 }));
  const executable = await createExecutableFixture();
  roots.push(executable);
  await mkdir(join(executable, "bin"));
  const ready = join(root, "ready"),
    termFile = join(root, "term"),
    secret = `drain-${Math.random().toString(36).slice(2)}-secret`;
  // The git shim blocks every fetch so the drain failure and the caller
  // interruption really overlap inside one live child. The SIGTERM trap is
  // installed before the ready marker, so observing the marker guarantees the
  // trap can record termination evidence.
  await writeFile(
    join(executable, "bin", "git"),
    `#!/bin/sh\ncase " $* " in *' fetch '*) trap ': > "${termFile}"' TERM; : > '${ready}'; while :; do sleep 1; done;; esac\nexec /usr/bin/git "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${executable}/bin:${saved.PATH}`;
  const fiber = Effect.runFork(
    Effect.provide(
      withRepository({ origin, kind: "github", ref: "main" }, (repository) =>
        repository.revision({ current: true }),
      ),
      Layer.merge(
        layer({
          githubApiBaseUrl: api.server.url.toString(),
          sourceTransport: () => value.bare,
        }),
        failingSpawner("fetch", secret),
      ),
    ),
  );
  try {
    for (let i = 0; i < 100 && !(await Bun.file(ready).exists()); i++) await Bun.sleep(10);
    expect(await Bun.file(ready).exists()).toBe(true);
    // Interrupt only after termination evidence exists. Before this fiber is
    // interrupted the only possible trigger for the SIGTERM trap is the drain
    // failure completing its deferred, so the drain failure is guaranteed to
    // have been recorded ahead of the interruption.
    for (let i = 0; i < 100 && !(await Bun.file(termFile).exists()); i++) await Bun.sleep(10);
    expect(await Bun.file(termFile).exists()).toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = publicFailure(exit.cause);
      expect(failure.code).toBe("CLEANUP_FAILED");
      expect(failure.message).toContain("pipe drain failed");
      expect(Cause.pretty(exit.cause)).not.toContain(secret);
    }
  } finally {
    await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    await api.server.stop(true);
  }
});
