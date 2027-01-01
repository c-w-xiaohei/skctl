import { Context, Effect, Exit, Layer, Schema } from "effect";
import { cp, lstat, mkdtemp, open, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { decodeStrictText } from "../content/text";
import { ConfigInvalid } from "../config/errors";
import { InvalidArgument } from "../errors";
import { SkillNotFound } from "../installed/errors";
import { processIdentity, processStatus } from "../runtime/process";
import { ProviderIntegrityFailed } from "../source/errors";
import type { SkillAddress } from "../source/schema";
import {
  DestinationExists,
  TransactionConflict,
  WriteFailed,
  readFailed,
  writeFailed,
} from "./errors";
import { isFileLockHeld, withFileLock } from "./file-lock";
import {
  assertPath,
  ensureDirectory,
  readOptional,
  statLenient,
  statOptional,
  syncDirectory,
  writeAtomic,
  writeSynced,
} from "./files";
import { contentHash, parseState, Transactions } from "./transaction";
import {
  materializationSchema,
  snapshotUseSchema,
  snapshotIdSchema,
  tombstoneOwnerSchema,
  type InstalledMaterialization,
  type StateContents,
  type SnapshotUse,
} from "./schema";

const strict = { onExcessProperty: "error" } as const;
const digestPattern = /^[a-f0-9]{64}$/;
const entries = Effect.fnUntraced(function* (path: string) {
  yield* assertPath(path, "directory", true);
  return yield* Effect.tryPromise({
    try: () =>
      readdir(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [] as string[];
        throw error;
      }),
    catch: readFailed(path),
  });
});

/** Expected JSON corruption is data, not a defect: parse failure becomes undefined. */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Publication durability requires per-file fsync; symbolic links and .git entries are unsafe. */
const syncContent: (path: string) => Effect.Effect<void, ProviderIntegrityFailed | WriteFailed> =
  Effect.fnUntraced(function* (path: string) {
    // A failed scan or stat inside publication is part of the write operation:
    // it surfaces as a typed write failure, never a bare defect.
    for (const entry of yield* Effect.tryPromise({
      try: () => readdir(path, { withFileTypes: true }),
      catch: writeFailed(path),
    })) {
      const child = join(path, entry.name);
      const stat = yield* Effect.tryPromise({
        try: () => lstat(child),
        catch: writeFailed(child),
      });
      if (entry.name === ".git" || stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()))
        return yield* new ProviderIntegrityFailed({
          message: "Prepared content contains an unsafe entry",
        });
      if (stat.isDirectory()) yield* syncContent(child);
      else
        yield* Effect.tryPromise({
          try: async () => {
            const file = await open(child, "r");
            try {
              await file.sync();
            } finally {
              await file.close();
            }
          },
          catch: writeFailed(child),
        }).pipe(Effect.uninterruptible);
    }
    yield* syncDirectory(path);
  });

/** Root resolution stays a synchronous host-input read; invalid input throws InvalidArgument. */
export function resolveStateRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform = process.platform,
) {
  if (env.SKCTL_STATE_DIR !== undefined) {
    if (!isAbsolute(env.SKCTL_STATE_DIR))
      throw new InvalidArgument({ message: "SKCTL_STATE_DIR must be absolute" });
    return resolve(env.SKCTL_STATE_DIR);
  }
  const home = env.HOME ?? homedir();
  if (platform === "win32") return join(env.LOCALAPPDATA ?? home, "skctl");
  if (platform === "darwin") return join(home, "Library", "Application Support", "skctl");
  return join(env.XDG_STATE_HOME ?? join(home, ".local", "state"), "skctl");
}

/** Validated content identity or a typed rejection; never throws. */
const contentPathEffect = (
  root: string,
  kind: "snapshots" | "configs",
  id: string,
): Effect.Effect<string, InvalidArgument> =>
  (kind === "snapshots" ? Schema.is(snapshotIdSchema)(id) : digestPattern.test(id))
    ? Effect.succeed(join(root, kind, id, kind === "snapshots" ? "root" : "config.jsonc"))
    : Effect.fail(new InvalidArgument({ message: "Invalid content identity" }));

/** Local publication authority. No provider, ref observation or acquisition lives here. */
export class StateCoordinator {
  readonly root: string;
  private readonly lock: string;
  private readonly transactions: Transactions;
  constructor(root = resolveStateRoot()) {
    this.root = resolve(root);
    this.lock = join(this.root, "mutation.lock");
    this.transactions = new Transactions(this.root);
  }

  withLock<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return Effect.gen({ self: this }, function* () {
      if (yield* isFileLockHeld(this.lock)) return yield* effect;
      return yield* withFileLock(
        this.lock,
        Effect.gen({ self: this }, function* () {
          yield* this.transactions.recover();
          return yield* effect;
        }),
      );
    });
  }

  read() {
    return Effect.gen({ self: this }, function* () {
      const path = join(this.root, "state.json");
      yield* assertPath(path, "file", true);
      return yield* parseState(yield* readOptional(path));
    });
  }

  publish(
    targets: readonly { readonly target: string; readonly bytes: string | Uint8Array }[],
    expectedState?: number,
    readSet?: readonly { readonly path: string; readonly hash: string | null }[],
  ) {
    return this.withLock(this.transactions.publish(targets, expectedState, readSet));
  }

  write(next: StateContents, expected: number) {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const current = yield* this.read();
        if (current.generation !== expected)
          return yield* new TransactionConflict({ message: "State generation changed" });
        const value = {
          version: 4 as const,
          generation: expected + 1,
          installed: [...next.installed],
          configs: next.configs,
        };
        if (!value.installed.every((item) => Schema.is(materializationSchema)(item)))
          return yield* new ConfigInvalid({ message: "Installed Skill identity is invalid" });
        const bytes = `${JSON.stringify(value)}\n`;
        const validated = yield* parseState(Buffer.from(bytes));
        yield* this.transactions.publish(
          [{ target: join(this.root, "state.json"), bytes }],
          expected,
        );
        return validated;
      }),
    );
  }

  snapshotRoot(snapshotId: string) {
    return Effect.gen({ self: this }, function* () {
      const path = yield* contentPathEffect(this.root, "snapshots", snapshotId);
      yield* assertPath(path, "directory", true);
      if (!(yield* statOptional(path)))
        return yield* new ProviderIntegrityFailed({ message: "Installed content is missing" });
      const marker = yield* statLenient(join(path, "SKILL.md"));
      if (!marker?.isFile() || marker.isSymbolicLink())
        return yield* new ProviderIntegrityFailed({
          message: "Installed Skill marker is unavailable",
        });
      return path;
    });
  }

  publishSnapshot(snapshotId: string, source: string) {
    return this.withLock(
      Effect.gen({ self: this }, function* () {
        const destination = yield* contentPathEffect(this.root, "snapshots", snapshotId);
        yield* assertPath(destination, "directory", true);
        if (yield* Effect.promise(() => lstat(destination).catch(() => undefined)))
          return yield* new DestinationExists({ message: "Snapshot already exists" });
        yield* assertPath(source, "directory");
        yield* ensureDirectory(join(this.root, "staging"));
        yield* Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => mkdtemp(join(this.root, "staging", "content-")),
            catch: writeFailed(join(this.root, "staging")),
          }),
          (stage) =>
            Effect.gen({ self: this }, function* () {
              const copy = join(stage, "root");
              yield* Effect.tryPromise({
                try: () =>
                  cp(source, copy, {
                    recursive: true,
                    dereference: false,
                    verbatimSymlinks: true,
                    errorOnExist: true,
                  }),
                catch: writeFailed(copy),
              }).pipe(Effect.uninterruptible);
              const marker = yield* Effect.tryPromise({
                try: () => lstat(join(copy, "SKILL.md")),
                catch: readFailed(join(copy, "SKILL.md")),
              });
              if (!marker.isFile() || marker.isSymbolicLink())
                return yield* new ProviderIntegrityFailed({
                  message: "Prepared Skill marker is unsafe",
                });
              yield* syncContent(copy);
              yield* ensureDirectory(join(this.root, "snapshots", snapshotId));
              yield* Effect.uninterruptible(
                Effect.gen({ self: this }, function* () {
                  yield* Effect.tryPromise({
                    try: () => rename(copy, destination),
                    catch: writeFailed(destination),
                  });
                  yield* syncDirectory(join(this.root, "snapshots", snapshotId));
                  yield* syncDirectory(join(this.root, "snapshots"));
                }),
              );
            }),
          (stage) => Effect.promise(() => rm(stage, { recursive: true, force: true })),
        );
      }),
    );
  }

  /** Publishes immutable bytes only; Config operations own validation and the state transaction. */
  publishConfig(bytes: Uint8Array) {
    return Effect.gen({ self: this }, function* () {
      yield* decodeStrictText(bytes);
      const digest = contentHash(bytes);
      const path = yield* contentPathEffect(this.root, "configs", digest);
      yield* this.withLock(
        Effect.gen(function* () {
          yield* assertPath(path, "file", true);
          const existing = yield* readOptional(path);
          if (existing && contentHash(existing) !== digest)
            return yield* new ProviderIntegrityFailed({
              message: "Installed Config digest mismatch",
            });
          if (!existing) yield* writeAtomic(path, bytes);
        }),
      );
      return digest;
    });
  }

  private createUse(snapshotId: string) {
    return Effect.gen({ self: this }, function* () {
      const path = join(this.root, "uses", `${crypto.randomUUID()}.json`);
      yield* ensureDirectory(join(this.root, "uses"));
      const identity = yield* processIdentity();
      yield* writeSynced(
        path,
        JSON.stringify({ ...identity, snapshotId, nonce: crypto.randomUUID() }),
        true,
      );
      yield* syncDirectory(join(this.root, "uses")).pipe(
        Effect.onError(() => Effect.promise(() => rm(path, { force: true }))),
      );
      return path;
    });
  }

  private finishUse(path: string | undefined) {
    return path
      ? this.withLock(
          Effect.tryPromise({
            try: () => rm(path, { force: true }),
            catch: writeFailed(path),
          }),
        )
      : Effect.void;
  }

  withInstalledRoot<A, E, R, EA = SkillNotFound, RA = never>(
    address: SkillAddress | (() => Effect.Effect<InstalledMaterialization, EA, RA>),
    use: (found: {
      readonly item: InstalledMaterialization;
      readonly root: string;
    }) => Effect.Effect<A, E, R>,
  ) {
    return Effect.suspend(() => {
      let usePath: string | undefined;
      const acquire = this.withLock(
        Effect.gen({ self: this }, function* () {
          const item =
            typeof address === "function"
              ? yield* address()
              : (yield* this.read()).installed.find(
                  (entry) => entry.source === address.source && entry.path === address.path,
                );
          if (!item) return yield* new SkillNotFound({ message: "Installed Skill not found" });
          const root =
            item.kind === "remote" ? yield* this.snapshotRoot(item.snapshotId) : item.root;
          yield* assertPath(root, "directory");
          if (item.kind === "remote") {
            yield* Effect.uninterruptible(
              Effect.gen({ self: this }, function* () {
                usePath = yield* this.createUse(item.snapshotId);
              }),
            );
          }
          return { item, root };
        }),
      );
      // Register cleanup before waiting for the lock. Cancellation while the
      // lock is being released must not strand a successfully created use.
      return acquire.pipe(
        Effect.flatMap(use),
        Effect.onExit(() => this.finishUse(usePath)),
      );
    });
  }

  withRunRoot<A, E, R>(use: (root: string) => Effect.Effect<A, E, R>) {
    const runs = join(this.root, "runs");
    return Effect.acquireUseRelease(
      Effect.andThen(
        ensureDirectory(runs),
        Effect.tryPromise({
          try: () => mkdtemp(join(runs, "operation-")),
          catch: writeFailed(runs),
        }),
      ),
      (directory) => {
        const root = join(directory, "root");
        return Effect.andThen(ensureDirectory(root), () => use(root));
      },
      (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
    );
  }

  gc() {
    return Effect.gen({ self: this }, function* () {
      const garbage: string[] = [];
      yield* this.withLock(
        Effect.gen({ self: this }, function* () {
          const state = yield* this.read();
          const snapshots = new Set(
            state.installed.filter((item) => item.kind === "remote").map((item) => item.snapshotId),
          );
          const configs = new Set(Object.values(state.configs).map((item) => item.digest));
          // Decoding every use record before touching any of them. One unreadable
          // or malformed record yields `null` and abandons the whole round:
          // nothing may be collected while an owner identity is in doubt
          // (old `return` semantics inside the scan).
          const collected = yield* Effect.gen({ self: this }, function* () {
            const uses: (SnapshotUse & { path: string })[] = [];
            for (const name of yield* entries(join(this.root, "uses"))) {
              const path = join(this.root, "uses", name);
              yield* assertPath(path, "file");
              // Corrupt or missing content decodes to null and abandons the round;
              // genuine read defects propagate instead of being mistaken for corruption.
              const probed = yield* Effect.gen(function* () {
                const bytes = yield* readOptional(path);
                const record = bytes === undefined ? undefined : parseJson(bytes.toString());
                const decoded = Schema.decodeUnknownExit(snapshotUseSchema, strict)(record);
                if (Exit.isFailure(decoded)) return null;
                return { ...decoded.value, path };
              });
              if (!probed) return null;
              uses.push(probed);
            }
            return uses;
          });
          if (!collected) return;
          for (const use of collected) {
            if ((yield* processStatus(use)) !== "dead") snapshots.add(use.snapshotId);
            else
              yield* Effect.tryPromise({
                try: () => rm(use.path),
                catch: writeFailed(use.path),
              }).pipe(Effect.uninterruptible);
          }
          const trash = join(this.root, "trash");
          yield* ensureDirectory(trash);
          for (const name of yield* entries(trash)) {
            const path = join(trash, name);
            const probed = yield* Effect.gen(function* () {
              yield* assertPath(path, "directory");
              yield* assertPath(join(path, "owner.json"), "file");
              const bytes = yield* readOptional(join(path, "owner.json"));
              const owner = bytes === undefined ? undefined : parseJson(bytes.toString());
              if (!Schema.is(tombstoneOwnerSchema)(owner)) return undefined;
              return owner;
            }).pipe(
              // Only the expected probe rejections authorize skipping; defects propagate.
              Effect.catchTags({
                CONFIG_INVALID: () => Effect.succeed(undefined),
                CONFIG_SYMLINK: () => Effect.succeed(undefined),
              }),
            );
            // Unprovable ownership never authorizes collection.
            if (probed && (yield* processStatus(probed)) === "dead") garbage.push(path);
          }
          for (const [kind, retained] of [
            ["snapshots", snapshots],
            ["configs", configs],
          ] as const) {
            for (const digest of yield* entries(join(this.root, kind))) {
              if (
                retained.has(digest) ||
                !(kind === "snapshots"
                  ? Schema.is(snapshotIdSchema)(digest)
                  : digestPattern.test(digest))
              )
                continue;
              const path = join(this.root, kind, digest);
              const intact = yield* Effect.gen({ self: this }, function* () {
                yield* assertPath(path, "directory");
                if (kind === "configs") {
                  const file = yield* contentPathEffect(this.root, kind, digest);
                  yield* assertPath(file, "file");
                  const bytes = yield* readOptional(file);
                  if (!bytes || contentHash(bytes) !== digest) return false;
                  yield* decodeStrictText(bytes);
                }
                return true;
              }).pipe(
                Effect.catchTags({
                  CONFIG_INVALID: () => Effect.succeed(false),
                  CONFIG_SYMLINK: () => Effect.succeed(false),
                  INVALID_ARGUMENT: () => Effect.succeed(false),
                  INVALID_UTF8: () => Effect.succeed(false),
                  TEXT_TOO_LARGE: () => Effect.succeed(false),
                }),
              );
              if (!intact) continue;
              const tombstone = join(trash, crypto.randomUUID());
              yield* ensureDirectory(tombstone);
              const identity = yield* processIdentity();
              yield* writeSynced(
                join(tombstone, "owner.json"),
                JSON.stringify({ ...identity, nonce: crypto.randomUUID() }),
                true,
              );
              yield* Effect.tryPromise({
                try: () => rename(path, join(tombstone, "content")),
                catch: writeFailed(join(tombstone, "content")),
              }).pipe(Effect.uninterruptible);
              garbage.push(tombstone);
            }
          }
        }),
      );
      for (const path of garbage)
        yield* Effect.uninterruptible(
          Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
    });
  }
}

/** State access service. Business callers never construct coordinators directly. */
export class State extends Context.Service<State, StateCoordinator>()("@skctl/core/storage/State") {
  /**
   * Environment-derived layer: resolves the state root at composition time.
   * A non-absolute SKCTL_STATE_DIR is the expected INVALID_ARGUMENT failure,
   * carrying the original message into the layer error channel. Hosts or tests
   * needing a custom root use `Layer.succeed(State, new StateCoordinator(root))`.
   */
  static readonly layer: Layer.Layer<State, InvalidArgument> = Layer.effect(
    State,
    Effect.try({
      try: () => new StateCoordinator(),
      catch: (error) => {
        if (error instanceof InvalidArgument) return error;
        throw error;
      },
    }),
  );
}
