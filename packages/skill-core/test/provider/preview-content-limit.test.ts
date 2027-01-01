import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { withRepository } from "../../src/source/service/remote/cache";
import { previewFiles } from "../../src/source/service/preview";
import { textLimit } from "../../src/content/text";
import { environmentLayer } from "../../src/runtime/environment";
import { repositoryFixture, serveRepository } from "./repository-fixture";

const layer = (githubApiBaseUrl: string) =>
  Layer.merge(environmentLayer({ cwd: "/", githubApiBaseUrl }), BunServices.layer);

test("bounded GitHub reads reject oversized metadata before requesting a blob and constrain cached bytes", async () => {
  const value = await repositoryFixture({
    "huge.txt": "x".repeat(2_000_000),
    "small.txt": "small\n",
  });
  const cache = await mkdtemp(join(tmpdir(), "skctl-preview-cache-")),
    saved = process.env.SKCTL_SOURCE_CACHE_DIR;
  process.env.SKCTL_SOURCE_CACHE_DIR = cache;
  const api = serveRepository(value);
  try {
    await Effect.runPromise(
      Effect.provide(
        withRepository(
          {
            origin: "https://github.com/acme/skills",
            kind: "github",
            ref: value.commit,
          },
          (reader) =>
            Effect.gen(function* () {
              const revision = yield* reader.revision({ current: true });
              const entries = yield* revision.readTree(revision.version.tree);
              const huge = entries.find((entry) => entry.path === "huge.txt")!,
                small = entries.find((entry) => entry.path === "small.txt")!;
              const oversized = yield* Effect.exit(revision.blobs([huge.oid], 1_048_576));
              expect(Exit.isFailure(oversized)).toBe(true);
              if (Exit.isFailure(oversized)) {
                const failure = Option.getOrThrow(Cause.findErrorOption(oversized.cause));
                expect(failure).toMatchObject({
                  _tag: "TEXT_TOO_LARGE",
                  byteLength: 2_000_000,
                });
              }
              expect(api.requests.some((path) => path.includes("/blobs/"))).toBe(false);
              expect(
                Buffer.from((yield* revision.blobs([small.oid], 100)).get(small.oid)!).toString(),
              ).toBe("small\n");
              const count = api.requests.length;
              const zero = yield* Effect.exit(revision.blobs([small.oid], 0));
              expect(Exit.isFailure(zero)).toBe(true);
              if (Exit.isFailure(zero)) {
                const failure = Option.getOrThrow(Cause.findErrorOption(zero.cause));
                expect(failure).toMatchObject({ _tag: "TEXT_TOO_LARGE", byteLength: 6 });
              }
              expect(api.requests).toHaveLength(count);
              const batch = yield* Effect.exit(revision.blobs([huge.oid, small.oid], 100));
              expect(Exit.isFailure(batch)).toBe(true);
              if (Exit.isFailure(batch)) {
                const failure = Option.getOrThrow(Cause.findErrorOption(batch.cause));
                expect((failure as { _tag?: string })._tag).toBe("TEXT_TOO_LARGE");
              }
              expect(api.requests).toHaveLength(count);
            }),
        ),
        layer(api.server.url.toString()),
      ),
    );
  } finally {
    await api.server.stop(true);
    if (saved === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
    else process.env.SKCTL_SOURCE_CACHE_DIR = saved;
    await rm(value.root, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  }
});

test("preview batches eligible content, refills after oversized files, and never fetches beyond its aggregate budget", async () => {
  const value = await repositoryFixture(
    Object.fromEntries([
      ["SKILL.md", "---\nname: preview\ndescription: Preview\n---\n"],
      ["a-huge.txt", "h".repeat(textLimit + 1)],
      ...Array.from({ length: 6 }, (_, index) => [
        `text-${index}.txt`,
        String(index).repeat(textLimit),
      ]),
    ]),
  );
  const installed = await mkdtemp(join(tmpdir(), "preview-empty-"));
  const saved = process.env.SKCTL_SOURCE_CACHE_DIR;
  process.env.SKCTL_SOURCE_CACHE_DIR = join(value.root, "cache");
  const api = serveRepository(value);
  try {
    const result = await Effect.runPromise(
      Effect.provide(
        withRepository(
          {
            origin: "https://github.com/acme/skills",
            kind: "github",
            ref: "main",
          },
          (repository) =>
            Effect.gen(function* () {
              const reader = yield* repository.revision({ commit: value.commit });
              return yield* previewFiles(reader, reader.version.tree, "", installed, new Map());
            }),
        ),
        layer(api.server.url.toString()),
      ),
    );
    expect(result.files.find((file) => file.path === "a-huge.txt")!.content).toEqual({
      kind: "unavailable",
      reason: "too-large",
    });
    expect(
      result.files.filter((file) => file.content.kind === "text").map((file) => file.path),
    ).toEqual(["SKILL.md", "text-0.txt", "text-1.txt", "text-2.txt"]);
    const requested = api.requests
      .filter((path) => path.includes("/blobs/"))
      .map((path) => path.split("/blobs/")[1]);
    const allowed = value.entries
      .filter((entry) =>
        ["SKILL.md", "text-0.txt", "text-1.txt", "text-2.txt"].includes(entry.path),
      )
      .map((entry) => entry.sha);
    expect(new Set(requested)).toEqual(new Set(allowed));
    expect(requested).toHaveLength(allowed.length);
  } finally {
    await api.server.stop(true);
    if (saved === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
    else process.env.SKCTL_SOURCE_CACHE_DIR = saved;
    await rm(value.root, { recursive: true, force: true });
    await rm(installed, { recursive: true, force: true });
  }
});
