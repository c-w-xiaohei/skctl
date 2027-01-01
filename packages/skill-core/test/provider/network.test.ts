import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { withRepository } from "../../src/source/service/remote/cache";
import { runProcess } from "../../src/runtime/process";
import { networkFixture, tlsFixture } from "./network-fixture";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer } from "effect";
import { environmentLayer } from "../../src/runtime/environment";

/** Test host: every operation composes once with the Bun process service. */
const layer = () => Layer.merge(environmentLayer({ cwd: "/" }), BunServices.layer);

/** Synthetic ref target the TLS API fixture resolves; no content is ever requested. */
const tlsCommit = createHash("sha1")
  .update("commit fixture identity for tls ref resolution")
  .digest("hex");

test("real smart HTTP Git ref, exact fetch and blob acquisition override hostile proxy configuration", async () => {
  const fixture = await networkFixture();
  const previous = { ...process.env };
  try {
    const config = join(fixture.root, "gitconfig");
    await writeFile(
      config,
      `[http "${fixture.targetUrl}"]\n proxy = http://127.0.0.1:1\n[http]\n proxy = http://127.0.0.1:2\n`,
    );
    process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CONFIG_COUNT = "2";
    process.env.GIT_CONFIG_KEY_0 = `http.${fixture.targetUrl}.proxy`;
    process.env.GIT_CONFIG_VALUE_0 = "http://127.0.0.1:3";
    process.env.GIT_CONFIG_KEY_1 = "credential.helper";
    process.env.GIT_CONFIG_VALUE_1 = "";
    for (const key of [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
    ])
      process.env[key] = "http://127.0.0.1:4";
    process.env.NO_PROXY = "*";
    process.env.no_proxy = "*";
    process.env.SKCTL_SOURCE_CACHE_DIR = join(fixture.root, "cache");
    const before = { ...process.env };
    await Effect.runPromise(
      Effect.provide(
        withRepository(
          {
            origin: fixture.targetUrl,
            kind: "git",
            ref: "main",
            proxy: fixture.proxyUrl,
            budgetMs: 5000,
          },
          (reader) =>
            Effect.gen(function* () {
              const version = yield* reader.revision({ current: true });
              expect(version.version.commit).toBe(fixture.commit);
              expect(
                (yield* version.readTree(version.version.tree)).some(
                  (entry) => entry.path === "SKILL.md",
                ),
              ).toBe(true);
              expect(fixture.direct).toBe(0);
              expect(fixture.routes.some((route) => route.includes("git-upload-pack"))).toBe(true);
              const contents = yield* version.blobs([fixture.selectedBlob, fixture.selectedBlob]);
              expect(contents.size).toBe(1);
              expect(Buffer.from(contents.get(fixture.selectedBlob)!).toString()).toContain(
                "name: network",
              );
              expect(fixture.transfers.map((transfer) => transfer.wants)).toEqual([
                [fixture.commit],
                [fixture.selectedBlob],
              ]);
              expect(fixture.transfers[1]!.objects).toEqual([`${fixture.selectedBlob} blob`]);
              expect(
                fixture.transfers[0]!.objects.every((object) => !object.endsWith(" blob")),
              ).toBe(true);
              expect(
                fixture.transfers.flatMap((transfer) => transfer.objects).join("\n"),
              ).not.toMatch(
                new RegExp(
                  [fixture.unrelatedBlob, fixture.historicalBlob, fixture.historicalCommit].join(
                    "|",
                  ),
                ),
              );
              const transfers = fixture.transfers.length;
              yield* version.blobs([fixture.selectedBlob]);
              expect(fixture.transfers).toHaveLength(transfers);
              expect(
                fixture.routes.filter((route) => route.includes("info/refs")).length,
              ).toBeGreaterThanOrEqual(2);
              expect(fixture.routes.some((route) => route.includes("git-upload-pack"))).toBe(true);
              expect(fixture.direct).toBe(0);
              expect(process.env).toEqual(before);
              expect(yield* Effect.promise(() => readFile(config, "utf8"))).toContain(
                "proxy = http://127.0.0.1:1",
              );
            }),
        ),
        layer(),
      ),
    );
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await fixture.close();
  }
});

test.skipIf(!Bun.semver.satisfies(Bun.version, ">=1.4.3"))(
  "real Bun HTTPS target via HTTP and HTTPS proxy trusts fixture CA and rejects untrusted CA",
  async () => {
    // Event-level timeline instrumentation. Socket, tunnel, API request and
    // child lifecycle stages are timestamped so a stall is attributed to a
    // phase (spawn cold start, CONNECT, TLS handshake, API response, resolve)
    // instead of surfacing as an undifferentiated harness timeout. Each probe
    // child additionally gets a hard process deadline: a genuinely wedged
    // child is killed and recorded as timed out rather than dangling.
    const timeline: { at: number; event: string; detail?: string }[] = [];
    const mark = (event: string, detail?: string) =>
      timeline.push({ at: Date.now(), event, ...(detail === undefined ? {} : { detail }) });
    const fixture = await tlsFixture();
    const options = {
      key: await readFile(join(fixture.root, "server.key")),
      cert: await readFile(join(fixture.root, "server.pem")),
    };
    // Servers live in the test scope so the finally cleanup can reach every
    // one of them no matter which setup step failed. `unclosed` joins them:
    // the finally collects close failures without throwing (a throw there
    // would replace an in-flight assertion error), and the teardown verdict
    // is asserted after the block, where it can never mask the original one.
    let api: import("node:https").Server | undefined;
    let httpProxy: import("node:http").Server | undefined;
    let httpsProxy: import("node:https").Server | undefined;
    const unclosed: string[] = [];
    try {
      api = createHttpsServer(options, (request, response) => {
        mark("api.request", request.url);
        const path = request.url!.split("?")[0]!;
        if (path.endsWith("/git/ref/heads/main")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ object: { sha: tlsCommit, type: "commit" } }));
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "not found" }));
      });
      api.on("secureConnection", () => mark("api.secureConnection"));
      await new Promise<void>((resolve) => api!.listen(0, "127.0.0.1", resolve));
      const apiPort = (api.address() as import("node:net").AddressInfo).port;
      // CONNECT proxy pair tunnelling into the API fixture: the fixture's own
      // tunnel targets its plain-text server, while these cases must reach the
      // exact-response GitHub API fixture. Transparent forwarding is the same
      // discipline the fixture tunnel documents.
      const tunnel = (
        request: import("node:http").IncomingMessage,
        client: import("node:stream").Duplex,
        head: Buffer,
      ) => {
        mark("proxy.connect", request.url);
        fixture.routes.push(request.url!);
        const upstream = connect(apiPort, "127.0.0.1", () => {
          mark("proxy.tunnel.established", request.url);
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length) upstream.write(head);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      };
      httpProxy = createHttpServer();
      httpProxy.on("connect", tunnel);
      httpProxy.on("connection", () => mark("proxy.http.connection"));
      httpsProxy = createHttpsServer(options);
      httpsProxy.on("connect", tunnel);
      httpsProxy.on("secureConnection", () => mark("proxy.https.secureConnection"));
      await Promise.all([
        new Promise<void>((resolve) => httpProxy!.listen(0, "127.0.0.1", resolve)),
        new Promise<void>((resolve) => httpsProxy!.listen(0, "127.0.0.1", resolve)),
      ]);
      const proxyPort = (server: import("node:http").Server) =>
        (server.address() as import("node:net").AddressInfo).port;
      const httpProxyUrl = `http://127.0.0.1:${proxyPort(httpProxy)}`;
      const httpsProxyUrl = `https://127.0.0.1:${proxyPort(httpsProxy)}`;
      // The child resolves one ref through the production GitHub transfer —
      // its Octokit client is the only production fetch/proxy/TLS path: the
      // frozen operation proxy is applied explicitly, hostile inherited
      // NO_PROXY is ignored, and TLS is verified against NODE_EXTRA_CA_CERTS.
      // Milestones are emitted as TLS_EVENT JSON lines on stderr (stdout stays
      // the bare resolution) and the real request is bounded by its own
      // deadline, so a wedged Octokit/socket fails inside the child with a
      // clear message instead of silently holding the process open.
      const script = join(fixture.root, "client.ts");
      // The probe's transitive closure imports bare packages (effect,
      // the Octokit client, env-paths, isomorphic-git). Bare resolution walks the
      // filesystem ancestors of the importing file, so a symlink inside this
      // fresh fixture root — the very first ancestor of client.ts — exposes
      // the workspace node_modules to the child with no install, no network
      // and no auto-install fallback. "junction" is ignored on POSIX and is
      // the unprivileged directory-link type on Windows. The root is a fresh
      // mkdtemp: nothing pre-exists at this path, and recursive removal of
      // the fixture root unlinks the symlink itself without ever following
      // it into the real node_modules.
      await symlink(
        join(import.meta.dir, "../../../../node_modules"),
        join(fixture.root, "node_modules"),
        "junction",
      );
      await writeFile(
        script,
        `import { makeSourceOperation } from '${join(import.meta.dir, "../../src/source/service/remote/network.ts")}';
import { GitHubTransfer } from '${join(import.meta.dir, "../../src/source/service/remote/github.ts")}';
import { GitObjects } from '${join(import.meta.dir, "../../src/source/service/remote/objects.ts")}';
import { Effect } from 'effect';
const milestone = (stage) =>
  console.error('TLS_EVENT ' + JSON.stringify({ t: Date.now(), label: process.env.LABEL, stage }));
milestone('runtime.start');
const operation = await Effect.runPromise(
  makeSourceOperation({ source: 'https://github.com/acme/skills', proxy: process.env.PROXY, budgetMs: 1500 }),
);
milestone('operation.ready');
const objects = new GitObjects(process.env.SKCTL_TLS_ROOT + '/objects.git');
const transfer = await Effect.runPromise(
  Effect.flatMap(
    GitHubTransfer.create('https://github.com/acme/skills', objects, operation, process.env.TARGET),
    (created) =>
      created ? Effect.succeed(created) : Effect.fail(new Error('GitHub transfer unavailable')),
  ),
);
milestone('transfer.created');
try {
  const sha = await Effect.runPromise(
    transfer.resolve('refs/heads/main').pipe(
      Effect.timeout(1500),
      Effect.catchTag('TimeoutError', () => Effect.fail(new Error('TLS probe resolve deadline exceeded'))),
    ),
  );
  milestone('resolve.done');
  console.log(sha);
}
catch (error) { console.error(String(error)); process.exitCode = 7; }
`,
      );
      // Each probe is one real child process with its own frozen environment
      // (per-case proxy/NO_PROXY/TARGET/CA isolation is unchanged); probes run
      // concurrently because serial Bun cold starts alone exceed the harness
      // budget, and concurrency keeps the direct case from paying for five
      // sequential boots. The hard deadline distinguishes a wedged child
      // (timedOut: true, evidence intact) from a slow one.
      const probe = async (
        label: string,
        env: Record<string, string | undefined>,
        deadlineMs: number,
      ) => {
        mark("probe.spawn", label);
        const startAt = Date.now();
        const outcome = await Effect.runPromise(
          Effect.provide(
            Effect.exit(runProcess({ cmd: ["bun", script], env }).pipe(Effect.timeout(deadlineMs))),
            BunServices.layer,
          ),
        );
        const finishedAt = Date.now();
        mark("probe.exit", label);
        const timedOut = outcome._tag !== "Success";
        const result = outcome._tag === "Success" ? outcome.value : undefined;
        const stderr = new TextDecoder().decode(result?.stderr ?? new Uint8Array());
        const milestones = stderr
          .split("\n")
          .filter((line) => line.startsWith("TLS_EVENT "))
          .map((line) => {
            try {
              return JSON.parse(line.slice("TLS_EVENT ".length)) as { t: number; stage: string };
            } catch {
              return undefined;
            }
          })
          .filter((entry) => entry !== undefined);
        return {
          label,
          timedOut,
          elapsedMs: finishedAt - startAt,
          // Child and parent share one clock: runtime.start minus the parent's
          // spawn timestamp is the cold-start cost, separating process boot
          // from time spent inside the real request path.
          spawnOverheadMs: milestones[0] === undefined ? undefined : milestones[0].t - startAt,
          milestones,
          status: result?.status,
          stdout: new TextDecoder().decode(result?.stdout ?? new Uint8Array()),
          stderr,
        };
      };
      const cases = [
        ["direct trusted TLS control", undefined, "", `https://127.0.0.1:${apiPort}`],
        ["HTTP proxy trusted TLS control", httpProxyUrl, "", undefined],
        ["HTTP proxy hostile NO_PROXY", httpProxyUrl, "*", undefined],
        ["HTTPS proxy trusted TLS control", httpsProxyUrl, "", undefined],
        ["HTTPS proxy hostile NO_PROXY", httpsProxyUrl, "*", undefined],
      ] as const;
      const probes: Promise<unknown>[] = cases.map(([label, proxy, bypass, target]) =>
        probe(
          label,
          {
            ...process.env,
            LABEL: label,
            NODE_EXTRA_CA_CERTS: fixture.ca,
            PROXY: proxy,
            TARGET: target ?? "https://target.invalid",
            NO_PROXY: bypass,
            no_proxy: bypass,
            HTTPS_PROXY: proxy ? "http://127.0.0.1:1" : "",
            https_proxy: "",
            ALL_PROXY: "",
            all_proxy: "",
            SKCTL_TLS_ROOT: fixture.root,
          },
          4000,
        ),
      );
      probes.push(
        probe(
          "untrusted CA rejection",
          {
            ...process.env,
            LABEL: "untrusted CA rejection",
            NODE_EXTRA_CA_CERTS: "",
            PROXY: httpProxyUrl,
            TARGET: "https://target.invalid",
            SKCTL_TLS_ROOT: fixture.root,
          },
          4000,
        ),
      );
      const settled = (await Promise.all(probes)) as {
        label: string;
        timedOut: boolean;
        elapsedMs: number;
        spawnOverheadMs?: number;
        milestones: { t: number; stage: string }[];
        status?: number;
        stdout: string;
        stderr: string;
      }[];
      const results = settled.slice(0, cases.length);
      const untrusted = settled[cases.length]!;
      mark("probes.settled");
      // Diagnostics stay out of the passing path: the timestamped timeline is
      // printed only when some probe hit its deadline, which is exactly the
      // stall whose phase attribution the instrumentation exists for.
      const probesEvidence = () =>
        settled.map((entry) => ({
          label: entry.label,
          timedOut: entry.timedOut,
          elapsedMs: entry.elapsedMs,
          spawnOverheadMs: entry.spawnOverheadMs,
          milestones: entry.milestones,
          status: entry.status,
          stderr: entry.stderr.trim(),
        }));
      if (settled.some((entry) => entry.timedOut))
        console.log("TLS probe timeline", { timeline, probes: probesEvidence() });
      expect(settled.every((entry) => !entry.timedOut)).toBe(true);
      expect(untrusted.status).toBe(7);
      expect(untrusted.stderr).toMatch(/certificate|cert|TLS/iu);
      // Direct per-probe comparison of the exact triple the probe reports —
      // label, status and trimmed stdout — while stderr and the milestone
      // timeline attach only to the failing comparison as diagnostics.
      const probeEvidence = (entry: (typeof settled)[number]) =>
        `stderr: ${entry.stderr.trim()}\nmilestones: ${JSON.stringify(entry.milestones)}`;
      for (const [index, [label]] of cases.entries()) {
        const entry = results[index]!;
        try {
          expect({
            label: entry.label,
            status: entry.status,
            stdout: entry.stdout.trim(),
          }).toEqual({ label, status: 0, stdout: tlsCommit });
        } catch (mismatch) {
          throw new Error(
            `TLS probe "${label}" diverged: ${mismatch instanceof Error ? mismatch.message : String(mismatch)}\n${probeEvidence(entry)}`,
            { cause: mismatch },
          );
        }
      }
      // One CONNECT per proxy case: four trusted proxy probes plus the
      // untrusted probe, which tunnels before its handshake is refused.
      expect(fixture.routes.filter((route) => route === "target.invalid:443")).toHaveLength(5);
      expect(fixture.routes).toHaveLength(5);
    } finally {
      // Deterministic teardown: destroy every tracked connection first, then
      // the close callback must actually complete — the timeout never
      // silently passes, it names the server that refused to close and fails
      // the test, so a connection/server leak can never masquerade as a clean
      // run. Every server is attempted independently so one wedged close
      // never blocks the remaining teardown or the fixture cleanup.
      for (const [name, server] of [
        ["api", api],
        ["httpProxy", httpProxy],
        ["httpsProxy", httpsProxy],
      ] as const) {
        if (!server) continue;
        server.closeAllConnections();
        const closed = await Promise.race([
          new Promise<"closed" | "failed">((resolve) =>
            server.close((error) => resolve(error ? "failed" : "closed")),
          ),
          new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1000)),
        ]);
        if (closed !== "closed") unclosed.push(`${name} (${closed})`);
      }
      await fixture.close();
    }
    // Close failures fail the test with the same message as before, but only
    // here — never inside the finally, where they would overwrite the
    // original assertion error.
    if (unclosed.length)
      throw new Error(`TLS fixture servers did not close cleanly: ${unclosed.join(", ")}`);
  },
  15000,
);
