// C1 Schema 迁移兼容性基线的 C2/C3 调用候选：与正式文件相同的场景、夹具、
// 字节断言与环境保存/恢复，调用形态改为 Effect——getWorkspace() 无实参，
// 环境经 coreLayer 提供；StateCoordinator/Transactions 方法即 Effect，
// 失败断言取 Cause 中首个类型化错误的 _tag（与原错误码同名）。
import { coreLayer, getWorkspace } from "../../src/index";
import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateCoordinator } from "../../src/storage/state";
import { Transactions } from "../../src/storage/transaction";

const failureTag = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? (Option.getOrUndefined(Cause.findErrorOption(exit.cause)) as { _tag?: string } | undefined)
        ?._tag
    : undefined;

// 保存并恢复外层 SKCTL_STATE_DIR，绝不向调用方环境泄漏覆盖。
function restoreState(previous: string | undefined) {
  if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
  else process.env.SKCTL_STATE_DIR = previous;
}

async function projectFixture() {
  const root = await mkdtemp(join(tmpdir(), "skctl-c1-config-"));
  const global = join(root, "global.jsonc");
  const project = join(root, "skctl.jsonc");
  await writeFile(global, "{}\n");
  return { root, global, project };
}

async function workspace(root: string, global: string) {
  const environment = { cwd: root, userConfigPath: global };
  return (await Effect.runPromise(Effect.provide(getWorkspace(), coreLayer(environment)))).value;
}

describe("persisted config documents", () => {
  // 嵌套严格对象必须按原样拒绝未知字段。
  test("nested strict objects reject unknown keys through the real read path", async () => {
    const f = await projectFixture();
    const previousState = process.env.SKCTL_STATE_DIR;
    try {
      process.env.SKCTL_STATE_DIR = join(f.root, "state");
      for (const [variant, text] of [
        ["agents key", '{ "agents": { "opencode": "managed", "other": "x" } }'],
        ["collection key", '{ "collections": { "team": { "extra": true } } }'],
        [
          "membership key",
          '{ "collections": { "team": { "members": { "review": { "source": "s", "path": "p", "extra": true } } } } }',
        ],
        [
          "reference key",
          '{ "collections": { "team": { "references": { "docs": { "collection": "t", "description": "d", "extra": true } } } } }',
        ],
      ] as const) {
        await writeFile(f.project, `${text}\n`);
        const value = await workspace(f.root, f.global);
        expect({
          variant,
          status: value.configs.find((config) => config.level === "project")!.file.status,
          effective: value.effective.status,
          bytes: await readFile(f.project, "utf8"),
        }).toEqual({ variant, status: "invalid", effective: "unavailable", bytes: `${text}\n` });
      }
      // 对照：合法文档（含 JSONC 注释与尾逗号）保持 complete。
      await writeFile(
        f.project,
        '{\n  // retained comment\n  "collections": { "team": {} },\n  "use": [],\n}\n',
      );
      const value = await workspace(f.root, f.global);
      expect(value.configs.find((config) => config.level === "project")!.file.status).toBe("valid");
      expect(value.effective.status).toBe("complete");
    } finally {
      restoreState(previousState);
      await rm(f.root, { recursive: true, force: true });
    }
  });

  // 缺失的 use 合法，null 与非字符串项必须拒绝；数组项错误以索引定位。
  test("optional use rejects null and non-string entries and locates array item errors", async () => {
    const f = await projectFixture();
    const previousState = process.env.SKCTL_STATE_DIR;
    try {
      process.env.SKCTL_STATE_DIR = join(f.root, "state");
      for (const text of ['{ "use": null }', '{ "use": [null] }', '{ "use": [123] }']) {
        await writeFile(f.project, `${text}\n`);
        const value = await workspace(f.root, f.global);
        expect(value.configs.find((config) => config.level === "project")!.file.status).toBe(
          "invalid",
        );
      }
      // 数组项的校验错误以 JSON Pointer 索引定位。
      await writeFile(f.project, '{ "use": [123] }\n');
      const problem = (await workspace(f.root, f.global)).configs.find(
        (config) => config.level === "project",
      )!.file.problem!;
      expect(problem.location).toMatchObject({ file: f.project, pointer: "/use/0" });
      // 对照：缺失 use 的合法文档。
      await writeFile(f.project, '{ "collections": { "team": {} } }\n');
      const value = await workspace(f.root, f.global);
      expect(value.configs.find((config) => config.level === "project")!.file.status).toBe("valid");
      expect(value.effective.status).toBe("complete");
    } finally {
      restoreState(previousState);
      await rm(f.root, { recursive: true, force: true });
    }
  });
});

describe("private state schema versions", () => {
  const legacyRemote = {
    kind: "remote" as const,
    source: "team",
    path: "review",
    name: "review",
    description: "Review",
    digest: "c".repeat(64),
    bindingDigest: "d".repeat(64),
    adoptedRevision: "e".repeat(40),
  };
  const identity = {
    status: "known" as const,
    canonicalOrigin: "https://example.test/repo.git",
    originRelativeSkillRoot: "review",
  };

  async function stateFixture() {
    const root = await mkdtemp(join(tmpdir(), "skctl-c1-state-"));
    return { root, file: join(root, "state.json") };
  }
  // 读取与正式文件相同的锁内路径：withLock 内先恢复事务再读。
  function read(root: string) {
    const coordinator = new StateCoordinator(root);
    return coordinator.withLock(coordinator.read());
  }

  // v1–v3 的 digest 映射为 snapshotId，digest 键在 v4 输出中消失，离线读取不改写字节。
  test("legacy remote digests map to snapshotId without rewriting state bytes", async () => {
    const { root, file } = await stateFixture();
    try {
      for (const version of [1, 2, 3] as const) {
        const installed =
          version === 1 ? [legacyRemote] : [{ ...legacyRemote, identityEvidence: identity }];
        const bytes = `${JSON.stringify({ version, generation: 7, installed, configs: {} })}\n`;
        await writeFile(file, bytes);
        const value = await Effect.runPromise(read(root));
        const item = value.installed[0]!;
        if (item.kind !== "remote") throw new Error("Expected remote materialization");
        expect({ version, snapshotId: item.snapshotId }).toEqual({
          version,
          snapshotId: legacyRemote.digest,
        });
        expect(Object.keys(item)).not.toContain("digest");
        expect(await readFile(file, "utf8")).toBe(bytes);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // 旧 digest 是快照身份的唯一来源：缺失时必须拒绝。
  test("legacy remote records without a digest are rejected", async () => {
    const { root, file } = await stateFixture();
    try {
      for (const version of [1, 2, 3] as const) {
        const { digest: _digest, ...withoutDigest } = legacyRemote;
        const installed =
          version === 1 ? [withoutDigest] : [{ ...withoutDigest, identityEvidence: identity }];
        await writeFile(
          file,
          `${JSON.stringify({ version, generation: 1, installed, configs: {} })}\n`,
        );
        expect(failureTag(await Effect.runPromiseExit(read(root)))).toBe("CONFIG_INVALID");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // 未知与未来版本一律拒绝。
  test("unknown and missing state versions are rejected", async () => {
    const { root, file } = await stateFixture();
    try {
      for (const document of [
        { version: 5, generation: 1, installed: [], configs: {} },
        { generation: 1, installed: [], configs: {} },
        { version: 0, generation: 1, installed: [], configs: {} },
      ]) {
        await writeFile(file, `${JSON.stringify(document)}\n`);
        expect(failureTag(await Effect.runPromiseExit(read(root)))).toBe("CONFIG_INVALID");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // v4 snapshotId 必须是 UUID 或 64 位小写 hex；exact 与 unresolved 记录的互斥键必须拒绝。
  test("v4 snapshotId formats and exact/unresolved exclusivity are enforced", async () => {
    const { root, file } = await stateFixture();
    const base = {
      kind: "remote" as const,
      source: "team",
      path: "review",
      name: "review",
      description: "Review",
      snapshotId: "c".repeat(64),
      bindingDigest: "d".repeat(64),
      adoptedRevision: "e".repeat(40),
      identityEvidence: identity,
    };
    const treeIdentity = { objectFormat: "sha1" as const, objectId: "f".repeat(40) };
    try {
      for (const item of [
        { ...base, snapshotId: "C".repeat(64) },
        { ...base, snapshotId: "c".repeat(32) },
        { ...base, snapshotId: "" },
        { ...base, snapshotId: "g".repeat(64) },
        { ...base, treeIdentity, revisionStatus: "unresolved" },
        { ...base, adoptedRevision: undefined, revisionStatus: "unresolved", treeIdentity },
        { ...base, revisionStatus: "unresolved" },
      ]) {
        await writeFile(
          file,
          `${JSON.stringify({ version: 4, generation: 1, installed: [item], configs: {} })}\n`,
        );
        expect(failureTag(await Effect.runPromiseExit(read(root)))).toBe("CONFIG_INVALID");
      }
      // 对照：合法 UUID、合法 64-hex exact（有无 treeIdentity）均可读取。
      for (const item of [
        { ...base, snapshotId: "0e851e88-8c42-4d90-9c3d-0e3a7c4b06f2" },
        { ...base, treeIdentity },
      ]) {
        await writeFile(
          file,
          `${JSON.stringify({ version: 4, generation: 1, installed: [item], configs: {} })}\n`,
        );
        await expect(Effect.runPromise(read(root))).resolves.toMatchObject({ version: 4 });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("transaction marker loose records", () => {
  const UUID = "0123abcd-4567-4876-89ab-0123456789ab";

  async function committedMarker(root: string, extra: Record<string, unknown> = {}) {
    const id = UUID;
    const target = join(root, "config.jsonc");
    await writeFile(target, "before\n");
    const stageRoot = join(root, "staging", id);
    await mkdir(stageRoot, { recursive: true });
    const bytes = Buffer.from("after\n");
    await writeFile(join(stageRoot, "0"), bytes);
    const hash = (input: Uint8Array) => new Bun.CryptoHasher("sha256").update(input).digest("hex");
    const marker = {
      status: "committed" as const,
      targets: [
        {
          target,
          stage: join(stageRoot, "0"),
          exists: true,
          old: hash(Buffer.from("before\n")),
          next: hash(bytes),
        },
      ],
      ...extra,
    };
    await mkdir(join(root, "transactions"), { recursive: true });
    await writeFile(join(root, "transactions", `${id}.json`), JSON.stringify(marker));
    return { target, id, marker };
  }

  // 宽松记录容忍未知键：携带未来字段的 committed 标记仍可恢复并前滚目标字节。
  test("a committed marker with unknown future fields still recovers", async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-c1-tx-"));
    try {
      const { target, id } = await committedMarker(root, { futureField: { added: true } });
      await Effect.runPromise(new Transactions(root).recover());
      expect(await readFile(target, "utf8")).toBe("after\n");
      await expect(readFile(join(root, "transactions", `${id}.json`))).rejects.toHaveProperty(
        "code",
        "ENOENT",
      );
      await expect(readFile(join(root, "staging", id, "0"))).rejects.toHaveProperty(
        "code",
        "ENOENT",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // 必需键缺失（包括 old 整个键缺失，区别于 old 为 null）仍是畸形标记：恢复必须冲突，目标与标记字节不变。
  test("markers missing required keys conflict without touching the target", async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-c1-tx-"));
    try {
      for (const mutate of [
        (marker: Record<string, unknown>) => {
          delete (marker.targets as Record<string, unknown>[])[0]!.old;
        },
        (marker: Record<string, unknown>) => {
          delete marker.status;
        },
        (marker: Record<string, unknown>) => {
          delete marker.targets;
        },
        (marker: Record<string, unknown>) => {
          marker.status = "rolled-back";
        },
      ]) {
        const { target, id } = await committedMarker(root);
        const path = join(root, "transactions", `${id}.json`);
        const marker = JSON.parse(await readFile(path, "utf8"));
        mutate(marker);
        const bytes = JSON.stringify(marker);
        await writeFile(path, bytes);
        expect(failureTag(await Effect.runPromiseExit(new Transactions(root).recover()))).toBe(
          "TRANSACTION_CONFLICT",
        );
        expect(await readFile(target, "utf8")).toBe("before\n");
        expect(await readFile(path, "utf8")).toBe(bytes);
        await rm(join(root, "transactions"), { recursive: true, force: true });
        await rm(join(root, "staging"), { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // state 记录同样容忍未知键；代次校验继续生效。
  test("a state record with unknown future fields still gates generation recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "skctl-c1-tx-"));
    const statePath = join(root, "state.json");
    const id = UUID;
    const stateDocument = (generation: number) => ({
      version: 4,
      generation,
      installed: [],
      configs: {},
    });
    const hash = (input: Uint8Array) => new Bun.CryptoHasher("sha256").update(input).digest("hex");
    // 组装一份内部自洽的崩溃现场：目标字节、暂存字节与声明哈希一一对应，
    // 只有声明的 expected/next 代次与实际状态的关系可变。
    const writeStateMarker = async (options: {
      preGeneration: number;
      stagedGeneration: number;
      expected: number;
      next: number;
    }) => {
      await writeFile(statePath, `${JSON.stringify(stateDocument(options.preGeneration))}\n`);
      const stageRoot = join(root, "staging", id);
      await mkdir(stageRoot, { recursive: true });
      const stageBytes = Buffer.from(
        `${JSON.stringify(stateDocument(options.stagedGeneration))}\n`,
      );
      await writeFile(join(stageRoot, "0"), stageBytes);
      await mkdir(join(root, "transactions"), { recursive: true });
      await writeFile(
        join(root, "transactions", `${id}.json`),
        JSON.stringify({
          status: "committed",
          targets: [
            {
              target: statePath,
              stage: join(stageRoot, "0"),
              exists: true,
              old: hash(Buffer.from(`${JSON.stringify(stateDocument(options.preGeneration))}\n`)),
              next: hash(stageBytes),
            },
          ],
          state: {
            target: statePath,
            expected: options.expected,
            next: options.next,
            futureField: true,
          },
        }),
      );
    };
    try {
      // 代次 2 → 3 的连贯前滚：未知键不破坏恢复，目标字节按暂存内容前滚。
      await writeStateMarker({ preGeneration: 2, stagedGeneration: 3, expected: 2, next: 3 });
      await Effect.runPromise(new Transactions(root).recover());
      expect(JSON.parse(await readFile(statePath, "utf8")).generation).toBe(3);
      // 对照：当前代次 3 落在声明区间 [0, 1] 之外时恢复必须冲突，字节不变。
      await rm(join(root, "transactions"), { recursive: true, force: true });
      await rm(join(root, "staging"), { recursive: true, force: true });
      await writeStateMarker({ preGeneration: 3, stagedGeneration: 1, expected: 0, next: 1 });
      expect(failureTag(await Effect.runPromiseExit(new Transactions(root).recover()))).toBe(
        "TRANSACTION_CONFLICT",
      );
      expect(JSON.parse(await readFile(statePath, "utf8")).generation).toBe(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("snapshot use records", () => {
  async function useFixture() {
    const root = await mkdtemp(join(tmpdir(), "skctl-c1-uses-"));
    const source = join(root, "source");
    const state = new StateCoordinator(join(root, "state"));
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: fixture\ndescription: Fixture\n---\n");
    // v1–v3 远程记录以 64-hex digest 作为快照身份。
    const digest = "f".repeat(64);
    await Effect.runPromise(state.publishSnapshot(digest, source));
    return { root, state, digest };
  }
  const useRecord = (extra: Record<string, unknown>) => ({
    pid: process.pid,
    nonce: crypto.randomUUID(),
    ...extra,
  });
  async function writeUses(state: StateCoordinator, records: Record<string, unknown>[]) {
    const directory = join(state.root, "uses");
    await mkdir(directory, { recursive: true });
    for (const [index, record] of records.entries())
      await writeFile(join(directory, `${index}.json`), JSON.stringify(record));
  }
  const snapshotRoot = (state: StateCoordinator, digest: string) =>
    join(state.root, "snapshots", digest, "root", "SKILL.md");

  // 历史使用记录只有 digest 键：GC 必须把它解释为 snapshotId 并继续保护对应快照。
  test("a legacy digest-only use record still protects its snapshot", async () => {
    const { root, state, digest } = await useFixture();
    try {
      // 对照：没有引用时快照被回收。
      await writeUses(state, []);
      await Effect.runPromise(state.gc());
      expect(await Bun.file(snapshotRoot(state, digest)).exists()).toBe(false);
      await Effect.runPromise(state.publishSnapshot(digest, join(root, "source")));
      await writeUses(state, [useRecord({ digest })]);
      await Effect.runPromise(state.gc());
      expect(await Bun.file(snapshotRoot(state, digest)).exists()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // 任何无法解码的使用记录都让 GC 在枚举时终止整轮回收（withLock 回调内 return，
  // 不是跳过该记录）：记录自身、其引用的快照与无关快照全部保守保留；
  // 移除畸形记录后，没有任何引用的快照才被回收。
  test("a malformed use record aborts collection conservatively until it is removed", async () => {
    for (const malformed of [
      (digest: string) => useRecord({ digest, snapshotId: digest }),
      (digest: string) => useRecord({ digest: null, snapshotId: digest }),
      (_digest: string) => useRecord({ snapshotId: "not-a-valid-snapshot-id" }),
    ]) {
      const { root, state, digest } = await useFixture();
      const other = "e".repeat(64);
      try {
        await Effect.runPromise(state.publishSnapshot(other, join(root, "source")));
        await writeUses(state, [malformed(digest)]);
        await Effect.runPromise(state.gc());
        expect(await Bun.file(join(state.root, "uses", "0.json")).exists()).toBe(true);
        expect(await Bun.file(snapshotRoot(state, digest)).exists()).toBe(true);
        expect(await Bun.file(snapshotRoot(state, other)).exists()).toBe(true);
        await rm(join(state.root, "uses", "0.json"));
        await Effect.runPromise(state.gc());
        expect(await Bun.file(snapshotRoot(state, digest)).exists()).toBe(false);
        expect(await Bun.file(snapshotRoot(state, other)).exists()).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  // 对照：合法 snapshotId 记录继续保护；未知键被宽松容忍。
  test("a snapshotId use record with unknown keys still protects its snapshot", async () => {
    const { root, state, digest } = await useFixture();
    try {
      await writeUses(state, [useRecord({ snapshotId: digest, futureField: 1 })]);
      await Effect.runPromise(state.gc());
      expect(await Bun.file(snapshotRoot(state, digest)).exists()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
