import { expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { readWorkspace } from "../../src/workspace/capture";
import { failure, failureValue, run } from "../effect-kit";
import { GitHubTransfer } from "../../src/source/service/remote/github";
import { GitObjects } from "../../src/source/service/remote/objects";
import { runProcess } from "../../src/runtime/process";
import {
  makeSourceOperation,
  makeTransportActivity,
  sourceChildEnv,
  sourceProxyConfigArgs,
  withinDeadline,
} from "../../src/source/service/remote/network";

test.serial(
  "workspace capture reads only the custom user scope, freezes it, and fails closed on inaccessible files",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-network-reader-"));
    const file = join(root, "arbitrary-user-name.jsonc");
    const previous = process.env.SKCTL_STATE_DIR;
    try {
      process.env.SKCTL_STATE_DIR = join(root, "state");
      const options = { cwd: root, userConfigPath: file };
      expect((await run(readWorkspace(), options)).capture.network).toEqual({});
      await writeFile(file, '{"network":{}}');
      expect((await run(readWorkspace(), options)).capture.network).toEqual({});
      await writeFile(file, '{"network":{"proxy":"https://user:secret@proxy.test:8443"}}');
      const captured = (await run(readWorkspace(), options)).capture.network;
      expect(Object.isFrozen(captured)).toBe(true);
      const workspace = await run(readWorkspace(), options);
      expect(workspace.capture.network).toEqual(captured);
      expect(JSON.stringify(workspace.view)).not.toContain("secret");
      await writeFile(file, '{"network":{"proxy":"http://next.test"}}');
      expect(captured!.proxy).toBe("https://user:secret@proxy.test:8443");
      expect((await run(readWorkspace(), options)).capture.network!.proxy).toBe("http://next.test");
      await chmod(file, 0);
      const unreadable = await run(readWorkspace(), options);
      expect(unreadable.capture.network).toBeUndefined();
      expect(unreadable.view.effective.status).toBe("unavailable");
      expect(unreadable.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "CONFIG_INVALID",
            location: expect.objectContaining({ file }),
          }),
        ]),
      );
      await chmod(file, 0o600);
      const blocked = join(root, "blocked");
      await mkdir(blocked);
      await chmod(blocked, 0);
      try {
        const sealed = await run(readWorkspace(), {
          ...options,
          userConfigPath: join(blocked, "missing"),
        });
        expect(sealed.capture.network).toBeUndefined();
        expect(sealed.view.effective.status).toBe("unavailable");
        expect(sealed.diagnostics).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "CONFIG_INVALID",
              location: expect.objectContaining({ file: join(blocked, "missing") }),
            }),
          ]),
        );
      } finally {
        await chmod(blocked, 0o700);
      }
    } finally {
      await chmod(file, 0o600).catch(() => undefined);
      if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
      else process.env.SKCTL_STATE_DIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("one deadline survives phases and caller cancellation keeps its reason private", async () => {
  // One absolute deadline is fixed at creation: a phase starting inside the
  // budget still runs, every phase after expiry fails fast instead of renewing it.
  const operation = await Effect.runPromise(makeSourceOperation({ source: "team", budgetMs: 25 }));
  await Bun.sleep(15);
  await Effect.runPromise(withinDeadline(operation, "ref")(Effect.void));
  await Bun.sleep(20);
  expect(
    failureValue(await Effect.runPromiseExit(withinDeadline(operation, "tree")(Effect.void))),
  ).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
  // Caller cancellation is fiber interruption: the host projection carries a
  // fixed message, never a caller-side reason.
  const interrupted = Effect.runFork(
    Effect.gen(function* () {
      const cancelled = yield* makeSourceOperation({ source: "team", budgetMs: 30_000 });
      return yield* withinDeadline(cancelled, "blob")(Effect.never);
    }),
  );
  await Effect.runPromise(Fiber.interrupt(interrupted));
  const cancelledExit = await Effect.runPromise(Fiber.await(interrupted));
  expect(Exit.isFailure(cancelledExit)).toBe(true);
  if (Exit.isFailure(cancelledExit)) {
    expect(Cause.hasInterruptsOnly(cancelledExit.cause)).toBe(true);
    expect(failure(cancelledExit)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
  }
  // The operation snapshot is frozen at creation; mutating the input afterwards
  // changes neither the proxy policy nor the budget.
  const mutableInput: { source: string; proxy?: string; budgetMs: number } = {
    source: "team",
    budgetMs: 100,
  };
  const frozen = await Effect.runPromise(makeSourceOperation(mutableInput));
  mutableInput.proxy = "http://late-mutation.test";
  mutableInput.budgetMs = 60_000;
  expect(Object.isFrozen(frozen)).toBe(true);
  expect(frozen.proxy).toBeUndefined();
  expect(frozen.budgetMs).toBe(100);
  // An operation cancelled before any work starts still performs no work and
  // reports bare cancellation.
  const preempted = Effect.runFork(
    Effect.gen(function* () {
      const early = yield* makeSourceOperation({ source: "team" });
      return yield* withinDeadline(early, "ref")(Effect.never);
    }),
  );
  await Effect.runPromise(Fiber.interrupt(preempted));
  const preemptedExit = await Effect.runPromise(Fiber.await(preempted));
  expect(Exit.isFailure(preemptedExit)).toBe(true);
  if (Exit.isFailure(preemptedExit)) {
    expect(Cause.hasInterruptsOnly(preemptedExit.cause)).toBe(true);
    expect(failure(preemptedExit)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
  }
});

test("the first abort remains authoritative when caller cancellation and deadline both occur", async () => {
  // Deadline expiry first: a caller cancellation arriving afterwards cannot
  // rewrite the authoritative timeout.
  const timedOut = Effect.runFork(
    Effect.gen(function* () {
      const operation = yield* makeSourceOperation({ source: "team", budgetMs: 10 });
      return yield* withinDeadline(operation, "tree")(Effect.sleep(5_000));
    }),
  );
  await Bun.sleep(30);
  await Effect.runPromise(Fiber.interrupt(timedOut));
  const timeoutExit = await Effect.runPromise(Fiber.await(timedOut));
  expect(failureValue(timeoutExit)).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
  // Caller cancellation first: the cancellation stays authoritative even after
  // the deadline passes.
  const cancelled = Effect.runFork(
    Effect.gen(function* () {
      const operation = yield* makeSourceOperation({ source: "team", budgetMs: 10 });
      return yield* withinDeadline(operation, "tree")(Effect.sleep(5_000));
    }),
  );
  await Effect.runPromise(Fiber.interrupt(cancelled));
  await Bun.sleep(30);
  const cancelledExit = await Effect.runPromise(Fiber.await(cancelled));
  expect(Exit.isFailure(cancelledExit)).toBe(true);
  if (Exit.isFailure(cancelledExit)) {
    expect(Cause.hasInterruptsOnly(cancelledExit.cause)).toBe(true);
    expect(failure(cancelledExit)).toEqual({
      code: "CANCELLED",
      message: "Operation cancelled",
    });
  }
});

test("a function phase is evaluated when the deadline fires, not when composed", async () => {
  // Attribution must snapshot the transfer in flight at fire time. The label
  // changes after the wrapper is composed but before the deadline fires, so
  // only evaluation inside the timer fiber can see the final value.
  const operation = await Effect.runPromise(makeSourceOperation({ source: "team", budgetMs: 60 }));
  let phase = "before";
  const fiber = Effect.runFork(withinDeadline(operation, () => phase)(Effect.sleep(5_000)));
  phase = "Git fetch";
  const dynamic = await Effect.runPromise(Fiber.await(fiber));
  expect(failureValue(dynamic)).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
  expect(failureValue(dynamic)).toHaveProperty("message", expect.stringContaining("Git fetch"));
  expect(failureValue(dynamic).message).not.toContain("before");
  // An already spent budget evaluates the function exactly once, in place.
  const spent = await Effect.runPromiseExit(withinDeadline(operation, () => phase)(Effect.void));
  expect(failureValue(spent)).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
});

test("transport attribution survives interruption and resets on clean exit", async () => {
  const activity = makeTransportActivity("Source read");
  expect(activity.phase()).toBe("Source read");
  // A command completing cleanly leaves no attribution behind: the session is
  // doing local work again, so a later deadline must report the read phase.
  await Effect.runPromise(activity.track("Git ls-remote")(Effect.void));
  expect(activity.current()).toBeUndefined();
  expect(activity.phase()).toBe("Source read");
  // Interruption mid-transfer means the interrupt arrived while the command
  // was in flight; the label is kept so an already-fired deadline still
  // attributes the transfer instead of a blank read phase.
  const fiber = Effect.runFork(activity.track("Git fetch")(Effect.never));
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(activity.current()).toBe("Git fetch");
  expect(activity.phase()).toBe("Git fetch");
});

test("deadline remains live during owned process I/O and garbage collection", async () => {
  const root = await mkdtemp(join(tmpdir(), "skctl-network-deadline-"));
  const pidFile = join(root, "pid");
  try {
    const operation = await Effect.runPromise(
      makeSourceOperation({ source: "team", budgetMs: 50 }),
    );
    const started = performance.now();
    const exit = await Effect.runPromiseExit(
      Effect.provide(
        withinDeadline(
          operation,
          "Git",
        )(runProcess({ cmd: ["/bin/sh", "-c", `echo $$ > '${pidFile}'; exec sleep 30`] })),
        BunServices.layer,
      ),
    );
    Bun.gc(true);
    expect(failureValue(exit)).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
    expect(performance.now() - started).toBeLessThan(1_000);
    // The owned child did not survive the deadline: reaped or already a zombie.
    expect(await Bun.file(pidFile).exists()).toBe(true);
    const pid = Number(await readFile(pidFile, "utf8"));
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    expect(!stat || /^\d+ \(.*\) Z /u.test(stat)).toBe(true);
    // The shared deadline is spent: the next phase fails fast rather than renewing it.
    expect(
      failureValue(await Effect.runPromiseExit(withinDeadline(operation, "tree")(Effect.void))),
    ).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copied child environment and later invocation config isolate explicit proxy policy", async () => {
  const env = {
    HTTP_PROXY: "http://hostile.test",
    NO_PROXY: "*",
    no_proxy: "*",
    KEEP: "auth",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "helper",
  };
  const operation = await Effect.runPromise(
    makeSourceOperation({
      source: "team",
      proxy: "https://user:secret@proxy.test:8443",
    }),
  );
  const child = sourceChildEnv(operation, env);
  for (const key of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ])
    expect(child[key]).toBe(operation.proxy);
  expect(child.NO_PROXY).toBe("");
  expect(child.no_proxy).toBe("");
  expect(child.KEEP).toBe("auth");
  expect(child.GIT_CONFIG_VALUE_0).toBe("helper");
  expect(env.HTTP_PROXY).toBe("http://hostile.test");
  expect(env.NO_PROXY).toBe("*");
  expect(
    sourceProxyConfigArgs(operation, "https://example.test/repo.git", [
      "http.https://example.test.proxy",
      "remote.origin.proxy",
      "credential.helper",
    ]),
  ).toEqual([
    "-c",
    `http.proxy=${operation.proxy}`,
    "-c",
    `http.https://example.test.proxy=${operation.proxy}`,
    "-c",
    `remote.origin.proxy=${operation.proxy}`,
    "-c",
    `http.https://example.test/repo.git.proxy=${operation.proxy}`,
  ]);
  const inherit = await Effect.runPromise(makeSourceOperation({ source: "team" }));
  expect(sourceChildEnv(inherit, env)).toEqual(env);
  expect(sourceChildEnv(inherit, env)).not.toBe(env);
  expect(sourceProxyConfigArgs(inherit, "https://example.test", [])).toEqual([]);
});

test("fetch shares operation and request cancellation through body consumption", async () => {
  const commit = "a".repeat(40);
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      requests++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("start"));
          },
        }),
      );
    },
  });
  try {
    const create = (budgetMs: number) =>
      Effect.gen(function* () {
        const operation = yield* makeSourceOperation({ source: "team", budgetMs });
        const transfer = yield* GitHubTransfer.create(
          "https://github.com/acme/skills",
          new GitObjects("/unused"),
          operation,
          server.url.toString(),
        );
        if (!transfer) throw new Error("missing transfer");
        return { operation, transfer };
      });
    // The shared deadline interrupts in-flight body consumption instead of
    // waiting for a response that never completes.
    const first = await Effect.runPromise(Effect.provide(create(50), BunServices.layer));
    const started = performance.now();
    const timed = await Effect.runPromiseExit(
      Effect.provide(
        withinDeadline(first.operation, "raw")(first.transfer.metadata(commit)),
        BunServices.layer,
      ),
    );
    expect(failureValue(timed)).toHaveProperty("_tag", "PROVIDER_TIMEOUT");
    expect(performance.now() - started).toBeLessThan(1_000);
    // Caller cancellation interrupts the same in-flight consumption and the
    // host projection stays a bare cancellation.
    const second = await Effect.runPromise(Effect.provide(create(30_000), BunServices.layer));
    const seen = requests;
    const fiber = Effect.runFork(
      Effect.provide(
        withinDeadline(second.operation, "raw")(second.transfer.metadata(commit)),
        BunServices.layer,
      ),
    );
    for (let attempt = 0; attempt < 200 && requests <= seen; attempt++) await Bun.sleep(5);
    expect(requests).toBeGreaterThan(seen);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const exit = await Effect.runPromise(Fiber.await(fiber));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(failure(exit)).toEqual({
        code: "CANCELLED",
        message: "Operation cancelled",
      });
    }
  } finally {
    await server.stop(true);
  }
});

test.skipIf(!Bun.semver.satisfies(Bun.version, ">=1.4.3"))(
  "Bun fetch closure supplies explicit proxy and Octokit uses that exact fetch",
  async () => {
    const commit = "a".repeat(40);
    const requests: string[] = [];
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(request.url);
        if (new URL(request.url).pathname.endsWith("/git/ref/heads/main"))
          return Response.json({ object: { sha: commit, type: "commit" } });
        return new Response("not found", { status: 404 });
      },
    });
    const create = (proxied: boolean) =>
      Effect.gen(function* () {
        const operation = yield* makeSourceOperation({
          source: "team",
          ...(proxied ? { proxy: proxy.url.href } : {}),
          budgetMs: 2000,
        });
        const transfer = yield* GitHubTransfer.create(
          "https://github.com/acme/skills",
          new GitObjects("/unused"),
          operation,
          "http://target.invalid",
        );
        if (!transfer) throw new Error("missing transfer");
        return transfer;
      });
    try {
      // .invalid cannot be directly reached in network-none; success is the proxy route.
      const transfer = await Effect.runPromise(Effect.provide(create(true), BunServices.layer));
      expect(
        await Effect.runPromise(Effect.provide(transfer.resolve("main"), BunServices.layer)),
      ).toBe(commit);
      expect(requests).toEqual([
        "http://target.invalid/repos/acme/skills/git/ref/heads/main",
        "http://target.invalid/repos/acme/skills/git/ref/tags/main",
      ]);
      // Control: the same unresolvable target without the explicit proxy is a
      // transport failure, so the success above really went through the proxy.
      const direct = await Effect.runPromiseExit(
        Effect.provide(
          Effect.gen(function* () {
            const transfer = yield* create(false);
            return yield* transfer.resolve("main");
          }),
          BunServices.layer,
        ),
      );
      expect(failureValue(direct)).toHaveProperty("_tag", "PROVIDER_UNAVAILABLE");
    } finally {
      await proxy.stop(true);
    }
  },
);

test.skipIf(!Bun.semver.satisfies(Bun.version, ">=1.4.3"))(
  "fetch uses native request-local bypass suppression only for an explicit proxy",
  async () => {
    const commit = "a".repeat(40);
    const responding = Object.assign(
      async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/git/ref/heads/"))
          return Response.json({ object: { sha: commit, type: "commit" } });
        return new Response("not found", { status: 404 });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responding);
    const explicitProxy = "http://proxy.test:7890";
    const create = (proxy?: string) =>
      Effect.gen(function* () {
        const operation = yield* makeSourceOperation({
          source: "team",
          ...(proxy === undefined ? {} : { proxy }),
        });
        const transfer = yield* GitHubTransfer.create(
          "https://github.com/acme/skills",
          new GitObjects("/unused"),
          operation,
          "http://target.invalid",
        );
        if (!transfer) throw new Error("missing transfer");
        return transfer;
      });
    try {
      const explicit = await Effect.runPromise(
        Effect.provide(create(explicitProxy), BunServices.layer),
      );
      expect(
        await Effect.runPromise(Effect.provide(explicit.resolve("main"), BunServices.layer)),
      ).toBe(commit);
      expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
        proxy: { url: explicitProxy, respectNoProxy: false },
      });
      const inherited = await Effect.runPromise(Effect.provide(create(), BunServices.layer));
      expect(
        await Effect.runPromise(Effect.provide(inherited.resolve("main"), BunServices.layer)),
      ).toBe(commit);
      expect(Object.hasOwn(fetchSpy.mock.calls[2]?.[1] ?? {}, "proxy")).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

test.skipIf(Bun.semver.satisfies(Bun.version, ">=1.4.3"))(
  "unsupported runtime rejects explicit proxy before fetch I/O but preserves inheritance",
  async () => {
    const commit = "a".repeat(40);
    const responding = Object.assign(
      async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/git/ref/heads/"))
          return Response.json({ object: { sha: commit, type: "commit" } });
        return new Response("not found", { status: 404 });
      },
      { preconnect: fetch.preconnect },
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(responding);
    const create = (proxy?: string) =>
      Effect.gen(function* () {
        const operation = yield* makeSourceOperation({
          source: "team",
          ...(proxy === undefined ? {} : { proxy }),
        });
        return yield* GitHubTransfer.create(
          "https://github.com/acme/skills",
          new GitObjects("/unused"),
          operation,
          "http://target.invalid",
        );
      });
    try {
      const rejected = await Effect.runPromiseExit(
        Effect.provide(create("http://user:secret@proxy.test:7890"), BunServices.layer),
      );
      const failure = failureValue(rejected);
      expect(failure).toHaveProperty("_tag", "PROVIDER_UNAVAILABLE");
      expect(failure.message).toMatch(/Bun 1\.4\.3 or newer/);
      expect(fetchSpy).not.toHaveBeenCalled();
      const inherited = await Effect.runPromise(Effect.provide(create(), BunServices.layer));
      expect(
        await Effect.runPromise(Effect.provide(inherited!.resolve("main"), BunServices.layer)),
      ).toBe(commit);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(Object.hasOwn(fetchSpy.mock.calls[0]?.[1] ?? {}, "proxy")).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  },
);

test.each([
  "HTTP 401 Authorization: Bearer bearer-secret\nProxy-Authorization: Basic basic-secret\npassword=password-secret token=known-secret",
  'HTTP 401 {"authorization":"token json-auth-secret","proxy-authorization":"Basic json-proxy-secret","password":"json-password-secret","token":"json-token-secret"}',
  `HTTP 401 ${JSON.stringify({ password: 'head"proxy-secret', authorization: 'Token head"auth-secret', token: 'head\\"token-secret', passwd: 'head"passwd-secret', api_key: 'head"key-secret' })}`,
  String.raw`HTTP 401 {'authorization':'Token head\'auth-secret','proxy-authorization':'Token head\'proxy-secret','password':'head\'password-secret','token':'head\\\'token-secret'}`,
])("provider response bodies never enter diagnostics (%#)", async (body) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body, { status: 401 }),
  });
  try {
    const transfer = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const operation = yield* makeSourceOperation({ source: "team" });
          return yield* GitHubTransfer.create(
            "https://github.com/acme/skills",
            new GitObjects("/unused"),
            operation,
            server.url.toString(),
          );
        }),
        BunServices.layer,
      ),
    );
    const exit = await Effect.runPromiseExit(
      Effect.provide(transfer!.metadata("a".repeat(40)), BunServices.layer),
    );
    const error = failureValue(exit);
    expect(error).toHaveProperty("_tag", "PROVIDER_AUTH_FAILED");
    for (const visible of [String(error), JSON.stringify(error), error.stack!])
      expect(visible).not.toContain("secret");
    expect(error.message).toContain("HTTP 401");
    expect(error.message.length).toBeLessThanOrEqual(1024);
    expect(error.cause).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("provider transport causes and credential URLs never enter diagnostics", async () => {
  // The mock covers only fetch's call signature; Bun's own preconnect static
  // is delegated to the original implementation so the mock stays `typeof fetch`.
  const failing = Object.assign(
    async (): Promise<Response> => {
      throw new Error("Authorization: Bearer top-secret", {
        cause: new Error("https://alice:password-secret@proxy.test:7890 " + "x".repeat(2000)),
      });
    },
    { preconnect: fetch.preconnect },
  );
  const failureSpy = spyOn(globalThis, "fetch").mockImplementation(failing);
  try {
    const transfer = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const operation = yield* makeSourceOperation({
            source: "team",
            proxy: "https://alice:password-secret@proxy.test:7890",
          });
          return yield* GitHubTransfer.create(
            "https://github.com/acme/skills",
            new GitObjects("/unused"),
            operation,
            "http://fixture.invalid",
          );
        }),
        BunServices.layer,
      ),
    );
    const exit = await Effect.runPromiseExit(
      Effect.provide(transfer!.metadata("a".repeat(40)), BunServices.layer),
    );
    const error = failureValue(exit);
    const visible = `${String(error)} ${JSON.stringify(error)} ${error.stack}`;
    expect(error).toHaveProperty("_tag", "PROVIDER_UNAVAILABLE");
    expect(visible).not.toMatch(/secret|alice|xxxxxxxx/);
    expect(visible).toContain("configured proxy https://proxy.test:7890");
    expect(error.cause).toBeUndefined();
  } finally {
    failureSpy.mockRestore();
  }
});
