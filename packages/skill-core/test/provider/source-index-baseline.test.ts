// C1 Schema 迁移兼容性基线。持久化来源索引是严格对象：版本、嵌套未知键、
// commit 大小写、revisions 键格式都必须按原样拒绝；无效索引在对象库初始化
// 之前失败且绝不改写。读取离线且不发起传输。
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import { environmentLayer } from "../../src/runtime/environment";
import { withRepository } from "../../src/source/service/remote/cache";

const ORIGIN = "https://example.test/baseline.git";
const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const layer = Layer.merge(
  environmentLayer({ cwd: "/", sourceTransport: () => "file:///unavailable" }),
  BunServices.layer,
);

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrThrow(Cause.findErrorOption(exit.cause)) as { _tag?: string })._tag
    : undefined;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-c1-index-"));
  const cache = join(root, "cache");
  const key = new Bun.CryptoHasher("sha256").update(ORIGIN).digest("hex");
  const directory = join(cache, "origins", key);
  await mkdir(directory, { recursive: true });
  return { root, cache, file: join(directory, "cache.json") };
}

function validIndex() {
  return {
    version: 1,
    canonicalOrigin: ORIGIN,
    lastUsedAt: Date.now(),
    refs: { main: { commit: COMMIT, observedAt: Date.now() } },
    revisions: { [COMMIT]: TREE },
  };
}

// 离线 commit 读取不发起网络传输；有效索引下对象缺失即确定未命中。
async function offlineRead(cache: string) {
  const saved = process.env.SKCTL_SOURCE_CACHE_DIR;
  process.env.SKCTL_SOURCE_CACHE_DIR = cache;
  try {
    return await Effect.runPromiseExit(
      Effect.provide(
        withRepository({ origin: ORIGIN, kind: "git", ref: "main" }, (reader) =>
          reader.revision({ commit: COMMIT, offline: true }),
        ),
        layer,
      ),
    );
  } finally {
    if (saved === undefined) delete process.env.SKCTL_SOURCE_CACHE_DIR;
    else process.env.SKCTL_SOURCE_CACHE_DIR = saved;
  }
}

test("an invalid source cache index is rejected before any transfer and never rewritten", async () => {
  const { root, cache, file } = await fixture();
  try {
    for (const [variant, content] of [
      ["not valid JSON", "{ broken"],
      ["future version", JSON.stringify({ ...validIndex(), version: 2 })],
      [
        "refs entry unknown key",
        JSON.stringify({
          ...validIndex(),
          refs: { main: { commit: COMMIT, observedAt: Date.now(), extra: true } },
        }),
      ],
      [
        "refs entry missing observedAt",
        JSON.stringify({ ...validIndex(), refs: { main: { commit: COMMIT } } }),
      ],
      [
        "uppercase ref commit",
        JSON.stringify({
          ...validIndex(),
          refs: { main: { commit: "A".repeat(40), observedAt: Date.now() } },
        }),
      ],
      [
        "uppercase revisions key",
        JSON.stringify({ ...validIndex(), revisions: { ["A".repeat(40)]: TREE } }),
      ],
      [
        "revisions value not an object id",
        JSON.stringify({ ...validIndex(), revisions: { [COMMIT]: "not-hex" } }),
      ],
      [
        "negative observedAt",
        JSON.stringify({
          ...validIndex(),
          refs: { main: { commit: COMMIT, observedAt: -1 } },
        }),
      ],
    ] as const) {
      await writeFile(file, content);
      expect(failureTag(await offlineRead(cache))).toBe("PROVIDER_INTEGRITY_FAILED");
      // 无效索引必须按原样保留：读取绝不改写它。
      expect({ variant, bytes: await readFile(file, "utf8") }).toEqual({ variant, bytes: content });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 对照：合法的索引在离线读取下得到确定未命中而不是完整性错误，无事实变化的读取不写回字节。
test("a valid index yields a definite offline miss without rewriting the file", async () => {
  const { root, cache, file } = await fixture();
  try {
    // lastUsedAt 取写入时刻：读取循环内绝不触发触碰写回，字节比较保持确定。
    const content = JSON.stringify({ ...validIndex(), lastUsedAt: Date.now() });
    await writeFile(file, content);
    const read = await offlineRead(cache);
    expect(Exit.isSuccess(read)).toBe(true);
    if (Exit.isSuccess(read)) expect(read.value).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
