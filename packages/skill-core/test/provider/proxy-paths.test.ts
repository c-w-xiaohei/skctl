import { expect, test as bunTest } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { createExecutableFixture } from "../executable-fixture";
import { networkFixture, tlsFixture } from "./network-fixture";

const test = Bun.semver.satisfies(Bun.version, ">=1.4.3") ? bunTest.serial : bunTest.skip;
const commit = "a".repeat(40);
const bytes = Buffer.from("---\nname: proxy\ndescription: Proxy\n---\n");
const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const treeBytes = Buffer.concat([Buffer.from("100644 SKILL.md\0"), Buffer.from(blob, "hex")]);
const tree = createHash("sha1")
  .update(`tree ${treeBytes.length}\0`)
  .update(treeBytes)
  .digest("hex");
const marker = { path: "SKILL.md", mode: "100644", type: "blob", sha: blob, size: bytes.length };
const imports = `
import { withRepository } from ${JSON.stringify(join(import.meta.dir, "../../src/source/service/remote/cache.ts"))};
import { GitHubTransfer } from ${JSON.stringify(join(import.meta.dir, "../../src/source/service/remote/github.ts"))};
import { GitObjects } from ${JSON.stringify(join(import.meta.dir, "../../src/source/service/remote/objects.ts"))};
import { makeSourceOperation } from ${JSON.stringify(join(import.meta.dir, "../../src/source/service/remote/network.ts"))};
import { environmentLayer } from ${JSON.stringify(join(import.meta.dir, "../../src/runtime/environment.ts"))};
import { publicFailure } from ${JSON.stringify(join(import.meta.dir, "../../src/errors.ts"))};
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer, Exit, Cause } from "effect";
import { expect } from 'bun:test';
expect(Bun.semver.satisfies(Bun.version, '>=1.4.3')).toBe(true);
const before = {...process.env};
const commit = process.env.COMMIT ?? '${commit}';
// A distinct second commit forces an independent cold lookup inside one
// operation, so a follow-up attempt demonstrably reaches the network again.
const commit2 = process.env.COMMIT2 ?? '${"b".repeat(40)}';
// Every repository operation carries the observable forbidden Git target,
// exactly like the legacy request-level transport default.
const transport = () => process.env.GIT_TARGET ?? 'http://127.0.0.1:1/forbidden.git';
const layer = (sourceTransport) => Layer.merge(
  environmentLayer({
    cwd: "/",
    ...(sourceTransport === undefined ? {} : { sourceTransport }),
    // The fallback and refusal cases observe canned fixture responses at this
    // API base, exactly like the legacy request default; TARGET overrides it
    // only where a case wires a real TLS or hostile direct endpoint.
    githubApiBaseUrl: process.env.TARGET ?? 'http://api.invalid',
  }),
  BunServices.layer,
);
const run = (effect) => Effect.runPromise(Effect.provide(effect, layer(transport)));
const request = {origin:'https://github.com/acme/skills', kind:'github', ref:'main', proxy:process.env.PROXY,
  budgetMs:Number(process.env.BUDGET ?? 5000)};
const failureOf = (exit) => {
  if (!Exit.isFailure(exit)) throw new Error('Expected failure, got success');
  return publicFailure(exit.cause);
};
`;

// Hostile inheritance exists only in a fresh child; neither process rewrites its environment.
async function client(body: string, env: Record<string, string | undefined>) {
  const root = await createExecutableFixture();
  try {
    const script = join(root, "client.ts");
    await writeFile(
      script,
      imports +
        body +
        `
expect(process.env).toEqual(before);
console.log('provider-paths-ok');
`,
    );
    const before = { ...process.env };
    const child = Bun.spawn([process.execPath, script], {
      env: {
        ...process.env,
        HTTP_PROXY: "http://127.0.0.1:1",
        http_proxy: "http://127.0.0.1:2",
        HTTPS_PROXY: "http://127.0.0.1:3",
        https_proxy: "http://127.0.0.1:4",
        ALL_PROXY: "http://127.0.0.1:5",
        all_proxy: "http://127.0.0.1:6",
        NO_PROXY: "*",
        no_proxy: "*",
        GH_TOKEN: "public-gh-sentinel",
        GITHUB_TOKEN: "public-github-sentinel",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.proxy",
        GIT_CONFIG_VALUE_0: "http://127.0.0.1:7",
        SKCTL_SOURCE_CACHE_DIR: join(root, "cache"),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(process.env).toEqual(before);
    expect(stderr).not.toMatch(
      /public-gh-sentinel|public-github-sentinel|enterprise-token-sentinel/,
    );
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(stdout.trim()).toBe("provider-paths-ok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("actual GitHub API and blob requests use the explicit proxy despite hostile inheritance", async () => {
  const routes: string[] = [],
    auth: string[] = [];
  let directCount = 0;
  const direct = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      directCount++;
      return new Response("direct route forbidden", { status: 500 });
    },
  });
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      routes.push(path);
      auth.push(request.headers.get("authorization") ?? "");
      if (path.includes("/commits/"))
        return Response.json({ sha: commit, commit: { tree: { sha: tree } } });
      if (path.includes("/trees/"))
        return Response.json({ sha: tree, truncated: false, tree: [marker] });
      if (path.includes("/blobs/"))
        return Response.json({
          sha: blob,
          encoding: "base64",
          content: bytes.toString("base64"),
          size: bytes.length,
        });
      return new Response(bytes);
    },
  });
  try {
    await client(
      `
await run(withRepository(request, repository =>
  Effect.gen(function* () {
    const version = yield* repository.revision({commit});
    const marker = (yield* version.readTree(version.version.tree)).find(entry=>entry.path==='SKILL.md');
    expect(Buffer.from((yield* version.blobs([marker.oid])).get(marker.oid)).toString()).toBe(${JSON.stringify(bytes.toString())});
    yield* version.blobs([marker.oid]);
  })
));
`,
      { PROXY: proxy.url.toString(), TARGET: direct.url.toString() },
    );
    expect(routes).toEqual([
      `/repos/acme/skills/commits/${commit}`,
      `/repos/acme/skills/git/trees/${tree}`,
      `/repos/acme/skills/git/blobs/${blob}`,
    ]);
    expect(auth.every((value) => value === "")).toBe(true);
    expect(directCount).toBe(0);
  } finally {
    proxy.stop(true);
    direct.stop(true);
  }
});

test("actual HTTPS GitHub trusts the fixture CA and refuses untrusted TLS without Git fallback", async () => {
  const tls = await tlsFixture();
  const apiRoutes: string[] = [],
    proxyHttpRoutes: string[] = [],
    tunnels: string[] = [];
  const authorization: string[] = [],
    directGitRoutes: string[] = [];
  const target = createHttpsServer(
    {
      key: await readFile(join(tls.root, "server.key")),
      cert: await readFile(join(tls.root, "server.pem")),
    },
    (request, response) => {
      const path = request.url!.split("?")[0]!;
      apiRoutes.push(path);
      authorization.push(request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          path.includes("/commits/")
            ? { sha: commit, commit: { tree: { sha: tree } } }
            : path.includes("/trees/")
              ? { sha: tree, truncated: false, tree: [marker] }
              : {
                  sha: blob,
                  encoding: "base64",
                  content: bytes.toString("base64"),
                  size: bytes.length,
                },
        ),
      );
    },
  );
  const gitTarget = createServer((request, response) => {
    directGitRoutes.push(request.url!);
    response.writeHead(503);
    response.end();
  });
  await Promise.all([
    new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => gitTarget.listen(0, "127.0.0.1", resolve)),
  ]);
  const sockets = new Set<import("node:stream").Duplex>();
  const proxy = createServer((request, response) => {
    // Raw and HTTP Git fallback have distinct URLs but share this observable proxy boundary.
    proxyHttpRoutes.push(request.url!);
    response.writeHead(503);
    response.end();
  });
  proxy.on("connect", (request, downstream, head) => {
    tunnels.push(request.url!);
    sockets.add(downstream);
    if (request.url !== "target.invalid:443") {
      downstream.destroy();
      return;
    }
    const upstream = connect((target.address() as AddressInfo).port, "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      downstream.pipe(upstream);
      upstream.pipe(downstream);
    });
    sockets.add(upstream);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const env = {
      PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      TARGET: "https://target.invalid",
      GIT_TARGET: `http://127.0.0.1:${(gitTarget.address() as AddressInfo).port}/forbidden.git`,
      NODE_EXTRA_CA_CERTS: tls.ca,
    };
    await client(
      `
await run(withRepository(request, repository =>
  Effect.gen(function* () {
    const version = yield* repository.revision({commit});
    const marker = (yield* version.readTree(version.version.tree)).find(entry=>entry.path==='SKILL.md');
    expect(Buffer.from((yield* version.blobs([marker.oid])).get(marker.oid)).toString()).toBe(${JSON.stringify(bytes.toString())});
  })
));
`,
      env,
    );
    const expectedApiRoutes = [
      `/repos/acme/skills/commits/${commit}`,
      `/repos/acme/skills/git/trees/${tree}`,
      `/repos/acme/skills/git/blobs/${blob}`,
    ];
    expect(apiRoutes).toEqual(expectedApiRoutes);
    expect(authorization).toEqual(["", "", ""]);
    expect(tunnels.length).toBeGreaterThan(0);
    expect(tunnels.every((route) => route === "target.invalid:443")).toBe(true);
    const trustedTunnels = tunnels.length;
    await client(
      `
// One TLS refusal must not poison the operation's later attempts — the exact
// coverage the legacy operation.signal.aborted assertion gave. Fiber
// interruption replaced the shared AbortSignal, and a poisoned operation
// would surface as interruption or a non-TLS failure on the next cold lookup
// instead of reaching a real handshake. The second commit forces an
// independent lookup; both attempts must fail as genuine TLS refusals.
const exit = await Effect.runPromiseExit(Effect.provide(
  withRepository(request, repository =>
    Effect.gen(function* () {
      return yield* Effect.all(
        [
          Effect.exit(repository.revision({commit})),
          Effect.exit(repository.revision({commit2})),
        ],
        { concurrency: 1 },
      );
    })
  ),
  layer(transport),
));
expect(Exit.isSuccess(exit)).toBe(true);
if (Exit.isSuccess(exit)) {
  for (const attempt of exit.value) {
    const failure = failureOf(attempt);
    expect(Cause.hasInterrupts(attempt.cause)).toBe(false);
    expect(failure.code).toBe('PROVIDER_UNAVAILABLE');
    expect(failure.message).toMatch(/certificate|cert|TLS/iu);
    expect(failure.message).not.toMatch(/public-gh-sentinel|public-github-sentinel/);
  }
}
`,
      { ...env, NODE_EXTRA_CA_CERTS: "" },
    );
    // Each refusal destroys its tunnel, so two genuine handshakes mean two new
    // CONNECT attempts. No authenticated API HTTP request, raw request,
    // proxied Git request or bypassed direct Git request follows a refusal.
    expect(tunnels.length).toBeGreaterThanOrEqual(trustedTunnels + 2);
    expect(tunnels.every((route) => route === "target.invalid:443")).toBe(true);
    expect(apiRoutes).toEqual(expectedApiRoutes);
    expect(proxyHttpRoutes).toEqual([]);
    expect(directGitRoutes).toEqual([]);
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const server of [proxy, target, gitTarget]) server.closeAllConnections();
    await Promise.all(
      [proxy, target, gitTarget].map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
    await tls.close();
  }
});

test("eligible API failure reuses explicit proxy and exact C for real smart HTTP Git fallback", async () => {
  const fixture = await networkFixture();
  const routes: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      routes.push(url.pathname);
      if (url.pathname.startsWith("/repos/"))
        return Response.json({ message: "unavailable" }, { status: 503 });
      // Boundary forwarding only: the backend still exchanges real Git protocol/pack bytes.
      const requestOptions = {
        method: request.method,
        headers: request.headers,
        body: request.method === "POST" ? await request.arrayBuffer() : undefined,
        proxy: { url: fixture.proxyUrl, respectNoProxy: false },
      };
      return fetch(new URL(url.pathname + url.search, fixture.proxyUrl), requestOptions);
    },
  });
  try {
    await client(
      `
await run(
  withRepository(request, repository =>
    Effect.gen(function* () {
      const version = yield* repository.revision({commit});
      expect(version.version.commit).toBe(commit);
      const marker = (yield* version.readTree(version.version.tree)).find(entry=>entry.path==='SKILL.md');
      expect(Buffer.from((yield* version.blobs([marker.oid])).get(marker.oid)).toString()).toContain('name: network');
      yield* version.blobs([marker.oid]);
    })
  )
);
`,
      { PROXY: proxy.url.toString(), COMMIT: fixture.commit, GIT_TARGET: fixture.targetUrl },
    );
    const apiRoutes = routes.filter((path) => path.startsWith("/repos/"));
    expect(apiRoutes.length).toBeGreaterThan(0);
    expect(apiRoutes.every((path) => path === `/repos/acme/skills/commits/${fixture.commit}`)).toBe(
      true,
    );
    expect(routes.some((path) => path.includes("git-upload-pack"))).toBe(true);
    expect(fixture.direct).toBe(0);
    expect(fixture.transfers.map((transfer) => transfer.wants)).toEqual([
      [fixture.commit],
      [fixture.selectedBlob],
    ]);
    expect(fixture.transfers.flatMap((transfer) => transfer.objects).join("\n")).not.toContain(
      fixture.historicalCommit,
    );
  } finally {
    proxy.stop(true);
    await fixture.close();
  }
});

test("fallback consumes the same elapsed SourceOperation budget rather than renewing it", async () => {
  const routes: string[] = [];
  // Leave fallback headers open at the HTTP boundary without a synthetic response.
  const proxy = createServer((request, response) => {
    const path = new URL(request.url!, "http://fixture.invalid").pathname;
    routes.push(path);
    if (path.startsWith("/repos/")) {
      setTimeout(() => {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "unavailable" }));
      }, 1500);
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    await client(
      `
const started = Date.now();
const exit = await Effect.runPromiseExit(Effect.provide(
  withRepository(request, repository => repository.revision({commit})),
  layer(() => 'http://git.invalid/remote.git'),
));
expect(failureOf(exit).code).toBe('PROVIDER_TIMEOUT');
expect(Date.now()-started).toBeLessThan(3500);
`,
      { PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, BUDGET: "2500" },
    );
    expect(routes[0]).toBe(`/repos/acme/skills/commits/${commit}`);
    expect(routes.some((path) => path.includes("info/refs"))).toBe(true);
    expect(routes.filter((path) => path.startsWith("/repos/"))).toHaveLength(1);
  } finally {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

test("actual HTTP auth, not-found, integrity and socket failures never start Git fallback", async () => {
  for (const [mode, code] of [
    ["auth", "PROVIDER_AUTH_FAILED"],
    ["missing", "SOURCE_NOT_FOUND"],
    ["integrity", "PROVIDER_INTEGRITY_FAILED"],
    ["socket", "PROVIDER_UNAVAILABLE"],
  ] as const) {
    const routes: string[] = [];
    const proxy = createServer((request, response) => {
      routes.push(request.url!);
      if (mode === "socket") {
        request.socket.destroy();
        return;
      }
      response.writeHead(mode === "auth" ? 401 : mode === "missing" ? 404 : 200, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          sha: tree,
          commit: { tree: { sha: tree } },
          message: "Bearer public-gh-sentinel",
        }),
      );
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      await client(
        `
const exit = await Effect.runPromiseExit(Effect.provide(
  withRepository(request, repository => repository.revision({commit})),
  layer(() => 'http://git.invalid/forbidden.git'),
));
expect(failureOf(exit).code).toBe(${JSON.stringify(code)});
`,
        { PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` },
      );
      expect(routes).toHaveLength(1);
      expect(routes[0]).toContain(`/repos/acme/skills/commits/${commit}`);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  }
});

test("enterprise HTTPS meta uses host credentials through explicit CONNECT; TLS refusal and auth do not switch route", async () => {
  const tls = await tlsFixture(),
    root = await createExecutableFixture();
  const routes: string[] = [],
    authorization: string[] = [];
  let status = 200;
  const target = createHttpsServer(
    {
      key: await readFile(join(tls.root, "server.key")),
      cert: await readFile(join(tls.root, "server.pem")),
    },
    (request, response) => {
      routes.push(request.url!);
      authorization.push(request.headers.authorization ?? "");
      response.writeHead(status, {
        "content-type": "application/json",
        "x-github-enterprise-version": "3.15.0",
      });
      response.end(
        JSON.stringify(
          status === 200 ? { installed_version: "3.15.0" } : { message: "bad credentials" },
        ),
      );
    },
  );
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const sockets = new Set<import("node:stream").Duplex>();
  const tunnels: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (request, downstream, head) => {
    tunnels.push(request.url!);
    sockets.add(downstream);
    const upstream = connect((target.address() as AddressInfo).port, "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      downstream.pipe(upstream);
      upstream.pipe(downstream);
    });
    sockets.add(upstream);
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    downstream.on("close", () => {
      sockets.delete(downstream);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      downstream.destroy();
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const bin = join(root, "bin"),
      markerPath = join(root, "gh-invocations");
    await mkdir(bin);
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${markerPath}'\nprintf '%s\\n' enterprise-token-sentinel\n`,
      { mode: 0o755 },
    );
    const env = {
      PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      PATH: `${bin}:${process.env.PATH}`,
      NODE_EXTRA_CA_CERTS: tls.ca,
    };
    const createTransfer = `Effect.gen(function* () {
  const operation = yield* makeSourceOperation({
    source: 'https://enterprise.invalid/acme/skills',
    proxy: process.env.PROXY,
    budgetMs: Number(process.env.BUDGET ?? 5000),
  });
  return yield* GitHubTransfer.create(
    'https://enterprise.invalid/acme/skills',
    new GitObjects(process.env.SKCTL_SOURCE_CACHE_DIR+'/objects.git'),
    operation,
  );
})`;
    await client(
      `
const api = await Effect.runPromise(Effect.provide(${createTransfer}, layer(undefined)));
expect(api).toBeInstanceOf(GitHubTransfer);
`,
      env,
    );
    status = 401;
    await client(
      `
const authExit = await Effect.runPromiseExit(Effect.provide(${createTransfer}, layer(undefined)));
expect(failureOf(authExit).code).toBe('PROVIDER_AUTH_FAILED');
`,
      env,
    );
    await client(
      `
const tlsExit = await Effect.runPromiseExit(Effect.provide(${createTransfer}, layer(undefined)));
expect(failureOf(tlsExit).code).toBe('PROVIDER_UNAVAILABLE');
`,
      { ...env, NODE_EXTRA_CA_CERTS: "" },
    );
    expect(routes).toEqual(["/api/v3/meta", "/api/v3/meta"]);
    expect(authorization).toEqual([
      "token enterprise-token-sentinel",
      "token enterprise-token-sentinel",
    ]);
    expect(tunnels).toEqual([
      "enterprise.invalid:443",
      "enterprise.invalid:443",
      "enterprise.invalid:443",
    ]);
    expect((await readFile(markerPath, "utf8")).trim().split("\n")).toEqual(
      Array(3).fill("auth token --hostname enterprise.invalid"),
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    proxy.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => target.close(() => resolve())),
    ]);
    await tls.close();
    await rm(root, { recursive: true, force: true });
  }
});
