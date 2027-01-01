import * as fs from "node:fs/promises";
import { join } from "node:path";
import * as git from "isomorphic-git";
import { Effect, Result } from "effect";
import { ConfigInvalid, ConfigSymlink } from "../../../config/errors";
import { runProcess } from "../../../runtime/process";
import { ProviderIntegrityFailed } from "../../errors";
import { WriteFailed } from "../../../storage/errors";
import { assertPath, ensureDirectory, writeAtomic } from "../../../storage/files";
import { assertSourceContentLimit } from "../../../content/text";

export const isOid = (value: string) => /^[a-f0-9]{40}$/.test(value);

const integrity = (message: string) => new ProviderIntegrityFailed({ message });

const largePackMarker = new Error(
  "Read large packs through native Git instead of loading them into JS",
);
/** Untagged plain sentinel: classified as integrity damage, never fallbackable. */
const identityDamage = new Error("Invalid commit identity");

type ObjectFailure = ProviderIntegrityFailed | ConfigInvalid | ConfigSymlink | WriteFailed;

// isomorphic-git does not accept an AbortSignal. Finish precisely one library
// call (including its filesystem callbacks) before observing interruption.
function objectIO<A, E = never, R = never>(
  evaluate: () => PromiseLike<A>,
  fallback?: () => Effect.Effect<A, E, R>,
) {
  return Effect.tryPromise({ try: evaluate, catch: (error) => error }).pipe(
    Effect.uninterruptible,
    Effect.catch((error): Effect.Effect<A, E | ObjectFailure, R> => {
      if (
        fallback &&
        (error === largePackMarker || error instanceof git.Errors.UnsafeFilepathError)
      )
        return fallback();
      if (
        error instanceof ConfigInvalid ||
        error instanceof ConfigSymlink ||
        error instanceof WriteFailed
      )
        return Effect.fail(error);
      return Effect.fail(integrity("Missing, corrupt or malformed Git object"));
    }),
  );
}

// Public write APIs also encode/hash objects. Suppress publication when verifying
// existing objects so a packed tree never gains a redundant loose copy.
const hashOnlyFs = { promises: { ...fs, writeFile: async () => {} } };

/** Local objects only. Git owns transport; isomorphic-git owns object formats. */
export class GitObjects {
  private inventorySnapshot?: {
    readonly generation: object;
    readonly value: ReadonlyMap<string, { kind: string; size: number }>;
  };
  private cache = {};
  private readonly trees = new Map<string, git.TreeObject>();
  private readonly packs = new Map<string, number>();
  private readonly blobSizes = new Map<string, number>();
  private readonly client;
  constructor(readonly directory: string) {
    this.client = {
      promises: {
        ...fs,
        readFile: async (path: string, options?: Parameters<typeof fs.readFile>[1]) => {
          // isomorphic-git invokes these two callbacks through its Promise API.
          await Effect.runPromise(assertPath(path, "file", true));
          if (path.endsWith(".pack")) {
            const size = (await fs.stat(path)).size;
            if (
              !this.packs.has(path) &&
              size + [...this.packs.values()].reduce((sum, bytes) => sum + bytes, 0) >
                64 * 1024 * 1024
            )
              throw largePackMarker;
            this.packs.set(path, size);
          }
          return fs.readFile(path, options);
        },
        writeFile: async (path: string, bytes: Uint8Array) => {
          await Effect.runPromise(writeAtomic(path, bytes));
          this.refreshStorage();
        },
      },
    };
  }

  invalidate() {
    this.trees.clear();
    this.refreshStorage();
  }
  private refreshStorage() {
    this.inventorySnapshot = undefined;
    this.cache = {};
    this.packs.clear();
  }

  private command(args: readonly string[]) {
    return Effect.gen({ self: this }, function* () {
      const result = yield* runProcess({
        cmd: ["git", `--git-dir=${this.directory}`, ...args],
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      });
      if (result.status) return yield* integrity(`Local Git object operation failed: ${args[0]}`);
      return result.stdout;
    });
  }

  initialize() {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.uninterruptible(ensureDirectory(this.directory));
      const head = yield* Effect.uninterruptible(
        Effect.promise(() => fs.lstat(join(this.directory, "HEAD")).catch(() => undefined)),
      );
      if (head) {
        yield* Effect.uninterruptible(assertPath(join(this.directory, "HEAD"), "file"));
        yield* Effect.uninterruptible(assertPath(join(this.directory, "config"), "file"));
        yield* Effect.uninterruptible(assertPath(join(this.directory, "objects"), "directory"));
        const alternates = yield* Effect.uninterruptible(
          Effect.promise(() =>
            fs.lstat(join(this.directory, "objects", "info", "alternates")).catch(() => undefined),
          ),
        );
        if (alternates)
          return yield* integrity("Shared object cache must not use alternate object stores");
        return;
      }
      const result = yield* runProcess({
        cmd: ["git", "init", "--bare", "--object-format=sha1", this.directory],
      });
      if (result.status) return yield* integrity("Cannot initialize Git object cache");
      yield* this.command(["config", "gc.auto", "0"]);
      yield* this.command(["config", "maintenance.auto", "false"]);
    });
  }

  /** A scan that overlapped a write must not populate the next generation. */
  inventory() {
    return Effect.suspend(() => {
      const snapshot = this.inventorySnapshot;
      if (snapshot && snapshot.generation === this.cache) return Effect.succeed(snapshot.value);
      const generation = this.cache;
      return Effect.map(this.readInventory(), (value) => {
        if (generation === this.cache) this.inventorySnapshot = { generation, value };
        return value;
      });
    });
  }

  private readInventory() {
    return Effect.gen({ self: this }, function* () {
      const generation = this.cache;
      // Headers only, never lazy-fetch missing promisor objects or inflate blobs.
      const output = yield* this.command([
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname) %(objecttype) %(objectsize)",
      ]);
      const found = new Map<string, { kind: string; size: number }>();
      for (const line of output.toString().trimEnd().split("\n").filter(Boolean)) {
        const [id, kind, count] = line.split(" "),
          size = Number(count);
        if (
          !id ||
          !isOid(id) ||
          !kind ||
          !/^(0|[1-9]\d*)$/.test(count ?? "") ||
          !Number.isSafeInteger(size)
        )
          return yield* integrity("Invalid Git object header");
        found.set(id, { kind, size });
      }
      if (this.cache === generation)
        for (const [id, header] of found)
          if (header.kind === "blob") this.noteBlobSize(id, header.size);
      return found;
    });
  }

  private blobIds() {
    return Effect.map(
      this.inventory(),
      (inventory) =>
        new Set([...inventory].filter(([, header]) => header.kind === "blob").map(([id]) => id)),
    );
  }

  /** Native transfers may add only the requested blobs; metadata requests pass no IDs. */
  fetch<A, E, R>(ids: readonly string[], transfer: Effect.Effect<A, E, R>) {
    return Effect.gen({ self: this }, function* () {
      const before = yield* this.blobIds();
      const allowed = new Set([...before, ...ids]);
      yield* transfer.pipe(
        Effect.flatMap(() =>
          Effect.gen({ self: this }, function* () {
            this.refreshStorage();
            const after = yield* this.blobIds();
            if ([...after].some((id) => !allowed.has(id)))
              return yield* integrity(
                ids.length
                  ? "Remote returned unrequested blobs"
                  : "Remote ignored metadata-only filtering",
              );
            const found = yield* this.inventory();
            if (ids.some((id) => found.get(id)?.kind !== "blob"))
              return yield* integrity("Requested blob transfer is incomplete");
          }),
        ),
        Effect.ensuring(Effect.sync(() => this.refreshStorage())),
      );
    });
  }

  noteBlobSize(id: string, size: number) {
    this.blobSizes.set(id, size);
  }
  blobSize(id: string) {
    return this.blobSizes.get(id);
  }

  missingBlobs(ids: readonly string[], maxBytes?: number) {
    return Effect.gen({ self: this }, function* () {
      if (ids.some((id) => !isOid(id))) return yield* integrity("Invalid object identity");
      const unique = [...new Set(ids)];
      if (!unique.length) return [];
      const headers = yield* this.inventory();
      const absent: string[] = [];
      for (const id of unique) {
        const header = headers.get(id);
        if (header && header.kind !== "blob") return yield* integrity("Expected cached blob");
        const size = header?.size ?? this.blobSize(id);
        if (size !== undefined) yield* assertSourceContentLimit(size, maxBytes);
        if (!header) absent.push(id);
      }
      return absent;
    });
  }

  blobs(ids: readonly string[], maxBytes?: number) {
    return Effect.gen({ self: this }, function* () {
      const unique = [...new Set(ids)];
      const absent = yield* this.missingBlobs(unique, maxBytes);
      if (absent.length) return yield* integrity("Missing blob object");
      const found = new Map<string, Uint8Array>();
      for (const oid of unique) {
        const bytes = yield* objectIO(
          async () => {
            const result = await git.readBlob({
              fs: this.client,
              gitdir: this.directory,
              oid,
              cache: this.cache,
            });
            return result.blob;
          },
          () => this.command(["cat-file", "blob", oid]),
        );
        const actual = yield* objectIO(async () => (await git.hashBlob({ object: bytes })).oid);
        if (actual !== oid) return yield* integrity("Corrupt cached blob");
        found.set(oid, bytes);
      }
      return found;
    });
  }

  commitTree(oid: string) {
    return Effect.gen({ self: this }, function* () {
      if (!isOid(oid)) return yield* integrity("Invalid commit identity");
      return yield* objectIO(
        async () => {
          const result = await git.readCommit({
            fs: this.client,
            gitdir: this.directory,
            oid,
            cache: this.cache,
          });
          if (result.oid !== oid || !isOid(result.commit.tree)) throw identityDamage;
          return result.commit.tree;
        },
        () =>
          Effect.gen({ self: this }, function* () {
            const object = yield* this.command(["cat-file", "commit", oid]);
            const actual = yield* objectIO(() =>
              git.writeObject({
                fs: hashOnlyFs,
                gitdir: this.directory,
                type: "commit",
                format: "content",
                object,
              }),
            );
            if (actual !== oid) return yield* integrity("Corrupt cached commit");
            const tree = yield* this.command(["rev-parse", "--verify", `${oid}^{tree}`]);
            return tree.toString().trim();
          }),
      ).pipe(
        Effect.flatMap((tree) =>
          isOid(tree) ? Effect.succeed(tree) : Effect.fail(integrity("Invalid commit identity")),
        ),
      );
    });
  }

  writeBlob(blob: Uint8Array, expected: string) {
    return Effect.gen({ self: this }, function* () {
      const actual = yield* objectIO(async () => (await git.hashBlob({ object: blob })).oid);
      if (actual !== expected) return yield* integrity("Remote blob identity mismatch");
      // The library skips existing objects, so validate before that shortcut too.
      const path = join(this.directory, "objects", expected.slice(0, 2), expected.slice(2));
      yield* Effect.uninterruptible(assertPath(path, "file", true));
      yield* objectIO(() => git.writeBlob({ fs: this.client, gitdir: this.directory, blob }));
    });
  }

  writeTree(tree: git.TreeObject, expected: string) {
    return Effect.gen({ self: this }, function* () {
      if (!isOid(expected)) return yield* integrity("Invalid tree identity");
      const path = join(this.directory, "objects", expected.slice(0, 2), expected.slice(2));
      yield* Effect.uninterruptible(assertPath(path, "file", true));
      const oid = yield* objectIO(() =>
        git.writeTree({ fs: this.client, gitdir: this.directory, tree }),
      );
      if (oid !== expected) return yield* integrity("Remote tree identity mismatch");
    });
  }

  tree(oid: string) {
    return Effect.gen({ self: this }, function* () {
      if (!isOid(oid)) return yield* integrity("Invalid tree identity");
      const cached = this.trees.get(oid);
      if (cached) return cached;
      const tree = yield* objectIO(
        async () => {
          const result = await git.readTree({
            fs: this.client,
            gitdir: this.directory,
            oid,
            cache: this.cache,
          });
          return result.tree;
        },
        () =>
          Effect.gen({ self: this }, function* () {
            const output = yield* this.command(["ls-tree", "-z", oid]);
            let decoded: string;
            try {
              decoded = new TextDecoder("utf-8", { fatal: true }).decode(output);
            } catch {
              return yield* integrity("Malformed cached tree listing");
            }
            const entries: git.TreeEntry[] = [];
            for (const record of decoded.split("\0").filter(Boolean)) {
              const tab = record.indexOf("\t"),
                [mode, type, entryOid] = record.slice(0, tab).split(" ");
              if (
                tab < 0 ||
                !mode ||
                !entryOid ||
                (type !== "blob" && type !== "tree" && type !== "commit")
              )
                return yield* integrity("Invalid tree entry");
              entries.push({ mode, type, oid: entryOid, path: record.slice(tab + 1) });
            }
            return entries;
          }),
      );
      const names = new Set<string>();
      for (const entry of tree) {
        if (
          !entry.path ||
          entry.path.includes("/") ||
          entry.path.includes("\0") ||
          [".", ".."].includes(entry.path) ||
          names.has(entry.path) ||
          !isOid(entry.oid)
        )
          return yield* integrity("Unsafe or duplicate tree entry");
        names.add(entry.path);
      }
      // The library decodes names permissively; round-trip identity rejects lossy UTF-8
      // and malformed encodings without maintaining another tree format parser.
      // writeTree is also the library's encoder/hash API. A write sink computes
      // the identity without materializing a second loose copy of packed trees.
      const rendered = yield* objectIO(() =>
        git.writeTree({
          fs: hashOnlyFs,
          gitdir: this.directory,
          tree: tree.map((entry) => ({ ...entry })),
        }),
      );
      if (rendered !== oid) return yield* integrity("Malformed or corrupt cached tree");
      this.trees.set(oid, tree);
      return tree;
    });
  }

  verifyTree(root: string) {
    return Effect.gen({ self: this }, function* () {
      const seen = new Set<string>(),
        pending = [root];
      while (pending.length) {
        const batch: string[] = [];
        while (pending.length && batch.length < 8) {
          const id = pending.pop();
          if (id === undefined) break;
          if (seen.has(id)) continue;
          seen.add(id);
          batch.push(id);
        }
        if (!batch.length) break;
        // Drain every owned read before the failure propagates, matching the
        // old allSettled batch semantics: no dangling tree reads escape.
        const results = yield* Effect.all(
          batch.map((id) => this.tree(id)),
          { concurrency: "unbounded", mode: "result" },
        );
        for (const result of results) {
          if (Result.isFailure(result)) return yield* Effect.fail(result.failure);
          for (const entry of result.success) if (entry.type === "tree") pending.push(entry.oid);
        }
      }
    });
  }
}
