import { Effect, Exit, Schema } from "effect";
import { copyFile, lstat, open, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { InvalidArgument } from "../errors";
import { ConfigInvalid } from "../config/errors";
import { TransactionConflict, readFailed, writeFailed } from "./errors";
import {
  stateSchema,
  transactionSchema,
  type PrivateState,
  type Transaction,
  type TransactionTarget,
} from "./schema";
import {
  assertPath,
  ensureDirectory,
  readOptional,
  syncDirectory,
  writeAtomic,
  writeSynced,
} from "./files";

export const contentHash = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const matches = (bytes: Uint8Array | undefined, hash: string | null) =>
  (bytes ? contentHash(bytes) : null) === hash;
const conflict = (message: string) => new TransactionConflict({ message });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const strict = { onExcessProperty: "error" } as const;

/** Evidence-bearing mutations inside recovery are typed writes; their failure must surface. */
const writeTransactionFailed = (target: string) => writeFailed(target, "transaction file");

const decodeState = (value: unknown) => Schema.decodeUnknownExit(stateSchema, strict)(value);

export const parseState = Effect.fnUntraced(function* (
  bytes?: Uint8Array,
): Effect.fn.Return<PrivateState, ConfigInvalid, never> {
  if (!bytes) return { version: 4, generation: 0, installed: [], configs: {} };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return yield* new ConfigInvalid({ message: "Invalid private state" });
  }
  const decoded = decodeState(value);
  if (Exit.isFailure(decoded))
    return yield* new ConfigInvalid({ message: "Invalid private state" });
  // The state schemas carry no transformations, so after strict validation the
  // original object IS the decoded value — including its input key order, which
  // the review baseline hashes byte for byte (C1 keeps this single reuse point).
  const state = value as typeof decoded.value;
  if (state.version === 4) return state;
  // v1-v3 carry the legacy `digest` identity. The projection preserves the old
  // spread construction exactly: remote digests become trailing snapshot ids,
  // local entries drop the digest, missing evidence defaults to unavailable.
  return {
    ...state,
    version: 4,
    installed: state.installed.map((item) => {
      const { digest, ...rest } = item;
      const identityEvidence =
        "identityEvidence" in item && item.identityEvidence !== undefined
          ? item.identityEvidence
          : ({ status: "unavailable" } as const);
      return rest.kind === "remote"
        ? { ...rest, identityEvidence, snapshotId: digest }
        : { ...rest, identityEvidence };
    }),
  };
});

/** Bounded child-process fault injection; no callback or alternate publication path. */
const checkpoint = Effect.fnUntraced(function* (phase: string) {
  if (process.env.SKCTL_TEST_BARRIER_AT === phase) {
    const release = process.env.SKCTL_TEST_BARRIER_RELEASE;
    if (!release) throw new Error("Barrier release path is required");
    while (!(yield* Effect.promise(() => lstat(release).catch(() => undefined))))
      yield* Effect.sleep(10);
  }
  if (process.env.SKCTL_TEST_CRASH_AT === phase) process.exit(97);
});

/** Reads a file's bytes when present; absent files are undefined, never silent. */
export const readTargetBytesOptional = Effect.fnUntraced(function* (path: string) {
  yield* assertPath(path, "file", true);
  return yield* readOptional(path);
});

const readTarget = readTargetBytesOptional;

/** Caller owns the mutation lock throughout staging, validation and recovery. */
export class Transactions {
  private readonly markers: string;
  private readonly staging: string;
  private readonly state: string;
  constructor(private readonly root: string) {
    this.markers = join(root, "transactions");
    this.staging = join(root, "staging");
    this.state = join(root, "state.json");
  }

  private validTarget(path: string) {
    return (
      isAbsolute(path) &&
      resolve(path) === path &&
      (path === this.state ||
        [
          "config.jsonc",
          "skctl.jsonc",
          "skctl.local.jsonc",
          "agent.jsonc",
          "skctl.agent.jsonc",
          "skctl.agent.local.jsonc",
        ].includes(basename(path)))
    );
  }

  publish(
    input: readonly { readonly target: string; readonly bytes: string | Uint8Array }[],
    expected?: number,
    readSet: readonly { readonly path: string; readonly hash: string | null }[] = [],
  ) {
    return Effect.gen({ self: this }, function* () {
      if (
        !input.length ||
        new Set(input.map((item) => item.target)).size !== input.length ||
        input.some((item) => !this.validTarget(item.target))
      )
        return yield* new InvalidArgument({ message: "Invalid transaction targets" });
      const id = crypto.randomUUID(),
        stageRoot = join(this.staging, id);
      yield* ensureDirectory(this.markers);
      const validateReadSet = Effect.fnUntraced(function* () {
        for (const item of readSet)
          if (!matches(yield* readTarget(item.path), item.hash))
            return yield* new TransactionConflict({
              message: "Captured transaction input changed",
              inputPath: item.path,
            });
      });
      const prepare = Effect.gen({ self: this }, function* () {
        const targets: TransactionTarget[] = [];
        let stateEntry: Transaction["state"];
        yield* validateReadSet();
        for (const [index, item] of input.entries()) {
          const old = yield* readTarget(item.target),
            stage = join(stageRoot, String(index));
          const bytes = typeof item.bytes === "string" ? Buffer.from(item.bytes) : item.bytes;
          yield* writeSynced(stage, bytes, true);
          targets.push({
            target: item.target,
            stage,
            exists: old !== undefined,
            old: old ? contentHash(old) : null,
            next: contentHash(bytes),
          });
          if (item.target === this.state) {
            const current = yield* parseState(old),
              next = yield* parseState(bytes);
            if (
              (expected !== undefined && current.generation !== expected) ||
              next.generation !== current.generation + 1
            )
              return yield* conflict("State generation changed");
            stateEntry = {
              target: this.state,
              expected: current.generation,
              next: next.generation,
            };
          }
        }
        yield* syncDirectory(stageRoot);
        for (const target of targets)
          if (!matches(yield* readTarget(target.target), target.old))
            return yield* conflict("Transaction target changed while staging");
        yield* validateReadSet();
        const marker: Transaction =
          stateEntry === undefined
            ? { status: "prepared", targets }
            : { status: "prepared", targets, state: stateEntry };
        return marker;
      });
      yield* Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          yield* ensureDirectory(stageRoot);
          // Explicitly interruptible rather than restored: on a fiber the host
          // already runs uninterruptible, restore would inherit that region and
          // pre-commit cancellation could never land. Everything after the
          // marker write stays uninterruptible, so a completion past the commit
          // point survives as a real receipt.
          const marker = yield* Effect.interruptible(prepare).pipe(
            Effect.onError(() =>
              Effect.promise(() => rm(stageRoot, { recursive: true, force: true })),
            ),
          );
          // A failed writeAtomic may already have renamed the marker before fsync.
          // From the first attempt onward only recovery can distinguish a referenced
          // stage from an orphan, under the same mutation lock.
          const path = join(this.markers, `${id}.json`);
          yield* writeAtomic(path, JSON.stringify(marker));
          yield* checkpoint("transaction-prepared");
          yield* writeAtomic(path, JSON.stringify({ ...marker, status: "committed" }));
          yield* checkpoint("transaction-committed");
          yield* this.recover();
        }),
      );
    });
  }

  recover() {
    return Effect.gen({ self: this }, function* () {
      yield* assertPath(this.markers, "directory", true);
      yield* assertPath(this.staging, "directory", true);
      const list = (path: string) =>
        Effect.tryPromise({
          try: () =>
            readdir(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return [] as string[];
              throw error;
            }),
          catch: readFailed(path),
        });
      const names = (yield* list(this.markers)).filter((name) => name.endsWith(".json")).sort();
      const ids = new Set(names.map((name) => name.slice(0, -5)));
      for (const name of yield* list(this.staging)) {
        const path = join(this.staging, name);
        yield* assertPath(path, "directory");
        if (!ids.has(name))
          yield* Effect.tryPromise({
            try: () => rm(path, { recursive: true }),
            catch: writeTransactionFailed(path),
          }).pipe(Effect.uninterruptible);
      }
      for (const name of names) yield* this.recoverTransaction(name);
    });
  }

  private replace(target: Transaction["targets"][number]) {
    return Effect.gen({ self: this }, function* () {
      yield* ensureDirectory(dirname(target.target));
      const adjacent = join(dirname(target.target), `.${crypto.randomUUID()}.stage`);
      yield* Effect.gen({ self: this }, function* () {
        yield* Effect.tryPromise({
          try: () => copyFile(target.stage, adjacent),
          catch: writeTransactionFailed(adjacent),
        });
        yield* Effect.tryPromise({
          try: async () => {
            const file = await open(adjacent, "r");
            try {
              await file.sync();
            } finally {
              await file.close();
            }
          },
          catch: writeTransactionFailed(adjacent),
        });
        if (!matches(yield* readTarget(target.target), target.old))
          return yield* conflict("Transaction target changed before replacement");
        yield* Effect.tryPromise({
          try: () => rename(adjacent, target.target),
          catch: writeTransactionFailed(target.target),
        });
        yield* syncDirectory(dirname(target.target));
        yield* checkpoint(
          target.target === this.state
            ? "transaction-state-replaced"
            : "transaction-config-replaced",
        );
      }).pipe(Effect.ensuring(Effect.promise(() => rm(adjacent, { force: true }))));
    });
  }

  private recoverTransaction(name: string) {
    return Effect.gen({ self: this }, function* () {
      const id = name.slice(0, -5),
        path = join(this.markers, name),
        stageRoot = join(this.staging, id);
      let value: unknown;
      try {
        value = JSON.parse((yield* readTarget(path))!.toString());
      } catch {
        return yield* conflict("Malformed transaction marker");
      }
      if (!uuid.test(id) || !Schema.is(transactionSchema)(value))
        return yield* conflict("Malformed transaction marker");
      const marker = value;
      const stateTarget = marker.targets.find((item) => item.target === this.state);
      if (
        !marker.targets.length ||
        new Set(marker.targets.map((item) => item.target)).size !== marker.targets.length ||
        !marker.targets.every(
          (item, index) =>
            this.validTarget(item.target) &&
            item.stage === join(stageRoot, String(index)) &&
            item.exists === (item.old !== null),
        ) ||
        Boolean(stateTarget) !== Boolean(marker.state) ||
        (marker.state && marker.state.target !== this.state)
      )
        return yield* conflict("Malformed transaction targets");
      yield* assertPath(stageRoot, "directory");
      // Validate all stages and targets before replacing any one of them.
      const targets = [];
      for (const target of marker.targets) {
        const staged = yield* readTarget(target.stage),
          current = yield* readTarget(target.target);
        if (!staged || !matches(staged, target.next))
          return yield* conflict("Transaction stage is unavailable");
        if (!matches(current, target.old) && !matches(current, target.next))
          return yield* conflict("Transaction target was edited");
        targets.push({ target, current });
      }
      if (marker.state) {
        const current = yield* parseState(yield* readTarget(this.state));
        const staged = yield* parseState(yield* readTarget(stateTarget!.stage));
        if (
          marker.state.next !== marker.state.expected + 1 ||
          staged.generation !== marker.state.next ||
          ![marker.state.expected, marker.state.next].includes(current.generation)
        )
          return yield* conflict("State generation changed");
      }
      if (marker.status === "prepared") {
        if (
          !targets.every(({ target, current }) => matches(current, target.old)) ||
          (marker.state &&
            (yield* parseState(yield* readTarget(this.state))).generation !== marker.state.expected)
        )
          return yield* conflict("Prepared transaction was partially published");
      } else {
        for (const { target, current } of targets)
          if (!matches(current, target.next)) yield* Effect.uninterruptible(this.replace(target));
        for (const { target } of targets)
          if (!matches(yield* readTarget(target.target), target.next))
            return yield* conflict("Transaction publication failed verification");
      }
      // Removing the marker first makes a crash here an orphan-stage cleanup, not an incomplete recovery.
      yield* Effect.uninterruptible(
        Effect.gen({ self: this }, function* () {
          yield* Effect.tryPromise({ try: () => rm(path), catch: writeTransactionFailed(path) });
          yield* syncDirectory(this.markers);
          yield* Effect.tryPromise({
            try: () => rm(stageRoot, { recursive: true }),
            catch: writeTransactionFailed(stageRoot),
          });
        }),
      );
    });
  }
}
