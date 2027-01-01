import type {
  InstalledResourceResult,
  LoadedInstalledSkill,
  RunSkillResult,
  RunSkillRequest,
  DownloadResourceResult,
  DownloadResourceRequest,
  ReadResourceResult,
  ReadResourceRequest,
  LoadedSkill,
  LoadSkillRequest,
  ResourceDescriptor,
} from "./domain.schema";
import { Effect, Exit } from "effect";
import { cp, lstat, open, readFile, readlink, readdir, rename, unlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

import type { SkillAddress } from "../source/schema";
import { InvalidArgument, TextTooLarge } from "../errors";
import { ConfigInvalid } from "../config/errors";
// OWNER: source batch — source/errors.ts is the single definition site.
import { ResourceNotFound, ProviderIntegrityFailed } from "../source/errors";
// OWNER: process batch — runtime/process.ts owns the whole child lifecycle:
// spawn, exit representation (128+n), signal names including unnamed numeric
// realtime signals, SIGTERM/SIGKILL escalation and the cancelled verdict.
import { runInteractiveProcess } from "../runtime/process";
// OWNER: state batch — storage/errors.ts.
import {
  WriteFailed,
  DestinationExists,
  ReadFailed,
  readFailed,
  writeFailed,
} from "../storage/errors";
import { statLenient, within } from "../storage/files";
import { InvalidResourcePath, UnsupportedEntry } from "./errors";
import { decodeStrictText, parseSkillFrontmatter, textLimit, type SkillMetadata } from "./text";
// OWNER: management batch — collection/names.ts validators return lazy Effects.
import { parseNameSegment } from "../collection/names";
import { parseResourcePath } from "./path";
import { State } from "../storage/state";
import { resolveInstalledSelector } from "../collection/resolve";

let contentHook: ((name: string) => void | Promise<void>) | undefined;
/** Test-only deterministic Reader I/O seam; it is intentionally not part of the public API. */
export function setContentHookForTest(next?: (name: string) => void | Promise<void>) {
  contentHook = next;
}
const contentSignal = (name: string) =>
  Effect.promise(() => contentHook?.(name) ?? Promise.resolve());

const resourceLimit = 10_000;
const resourceDepthLimit = 32;
const resourceWorkLimit = textLimit;

/**
 * Selector resolution runs inside the same mutation-lock acquisition that
 * registers the snapshot use: validation cannot drift away from use protection.
 * Resolution failures (typed errors from `resolveInstalledSelector`) fail the
 * acquisition, matching the legacy throw inside the lookup callback.
 *
 * `declaration` is declared per execution of this generator: re-running the
 * effect re-enters the generator body and re-initializes it, so two runs of
 * the same effect value can never share evidence. The single assignment in the
 * resolution callback is ordered before the use callback by
 * `acquireUseRelease`'s sequencing on the same fiber, exactly like the legacy
 * closure capture.
 */
function withTarget<A, E, R>(
  selector: string,
  operation: (found: {
    readonly root: string;
    readonly metadata: SkillMetadata;
    readonly provenance: ReadResourceResult["provenance"];
  }) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const state = yield* State;
    let declaration: ReadResourceResult["provenance"]["declaration"];
    return yield* state.withInstalledRoot(
      () =>
        Effect.gen(function* () {
          const resolved = yield* resolveInstalledSelector(selector);
          declaration = resolved.declaration;
          return resolved.item;
        }),
      ({ item, root }) =>
        Effect.gen(function* () {
          const marker = yield* statLenient(join(root, "SKILL.md"));
          if (!marker?.isFile() || marker.isSymbolicLink())
            return yield* new ProviderIntegrityFailed({
              message: "Installed Skill marker is unavailable",
            });
          return yield* operation({
            root,
            metadata: { name: item.name, description: item.description },
            provenance: {
              source: item.source,
              origin: item.kind === "remote" ? ("git" as const) : ("local" as const),
              declaration,
              stability:
                item.kind === "remote" ? ("immutable" as const) : ("mutable-local" as const),
            },
          });
        }),
    );
  });
}

function safeEntry(root: string, path: string) {
  return Effect.gen(function* () {
    yield* parseResourcePath(path);
    const candidate = resolve(root, path);
    if (relative(root, candidate).startsWith(".."))
      return yield* new InvalidResourcePath({ message: "Resource escapes Skill root" });
    let current = root;
    const parts = path.split("/");
    const probe = statLenient;
    for (const part of parts.slice(0, -1)) {
      current = join(current, part);
      const stat = yield* probe(current);
      if (!stat) return yield* new ResourceNotFound({ message: "Resource not found" });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        return yield* new UnsupportedEntry({ message: "Resource has an unsafe path" });
    }
    return {
      candidate,
      stat: yield* probe(candidate),
    };
  });
}

function safeFile(root: string, path: string) {
  return Effect.gen(function* () {
    const { candidate, stat } = yield* safeEntry(root, path);
    if (!stat?.isFile() || stat.isSymbolicLink())
      return yield* new ResourceNotFound({ message: "Resource not found" });
    return candidate;
  });
}

function readText(root: string, path: string) {
  return Effect.gen(function* () {
    const file = yield* safeFile(root, path);
    if (
      (yield* Effect.tryPromise({ try: () => lstat(file), catch: readFailed(file) })).size >
      textLimit
    )
      return yield* new TextTooLarge({ message: "Text exceeds limit" });
    return yield* decodeStrictText(
      yield* Effect.tryPromise({ try: () => readFile(file), catch: readFailed(file) }),
    );
  });
}

/** List a bounded page of resources in a discoverable installed Skill. */
export const listResources = Effect.fnUntraced(function* (request: {
  readonly selector: string;
  readonly directory?: string;
  readonly all: boolean;
  readonly recursive: boolean;
  readonly offset: number;
  readonly limit: number;
}) {
  if (
    !Number.isSafeInteger(request.offset) ||
    request.offset < 0 ||
    request.offset > resourceLimit ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 200
  )
    return yield* new InvalidArgument({ message: "Invalid listing offset or limit" });
  return yield* withTarget(request.selector, ({ root }) =>
    Effect.gen(function* () {
      const directory = request.directory?.replace(/\/$/u, "") || "";
      if (request.directory && !directory)
        return yield* new InvalidResourcePath({ message: "Invalid resource path" });
      let base = root;
      if (directory) {
        const found = yield* safeEntry(root, directory);
        if (!found.stat) return yield* new ResourceNotFound({ message: "Resource not found" });
        if (!found.stat.isDirectory() || found.stat.isSymbolicLink())
          return yield* new UnsupportedEntry({ message: "Resource is not a safe directory" });
        base = found.candidate;
      }
      const entries: { path: string; kind: "file" | "directory" | "unsupported" }[] = [];
      let seen = 0;
      let work = 0;
      let more = false;
      const visit = (
        location: string,
        prefix: string,
        depth: number,
      ): Effect.Effect<void, TextTooLarge | ReadFailed> =>
        Effect.gen(function* () {
          if (depth > resourceDepthLimit)
            return yield* new TextTooLarge({
              message: "Resource traversal exceeds depth limit",
            });
          const children = yield* Effect.tryPromise({
            try: () => readdir(location, { withFileTypes: true }),
            catch: readFailed(location),
          });
          work += children.reduce((sum, item) => sum + Buffer.byteLength(item.name) + 64, 0);
          if (work > resourceWorkLimit || children.length > resourceLimit)
            return yield* new TextTooLarge({ message: "Resource traversal exceeds work limit" });
          children.sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name)));
          for (const child of children) {
            if (!request.all && child.name.startsWith(".")) continue;
            const path = prefix ? `${prefix}/${child.name}` : child.name;
            const childPath = join(location, child.name);
            const stat = yield* Effect.tryPromise({
              try: () => lstat(childPath),
              catch: readFailed(childPath),
            });
            const kind =
              stat.isSymbolicLink() ||
              child.name === ".git" ||
              child.name.includes("\\") ||
              (!stat.isFile() && !stat.isDirectory())
                ? ("unsupported" as const)
                : stat.isDirectory()
                  ? ("directory" as const)
                  : ("file" as const);
            seen++;
            if (seen > resourceLimit)
              return yield* new TextTooLarge({
                message: "Resource traversal exceeds entry limit",
              });
            if (seen > request.offset) {
              if (entries.length === request.limit) {
                more = true;
                return;
              }
              entries.push({ path, kind });
            }
            if (request.recursive && kind === "directory") {
              yield* visit(join(location, child.name), path, depth + 1);
              if (more) return;
            }
          }
        });
      yield* visit(base, directory, 0);
      return { entries, more };
    }),
  );
});

function descriptor(
  path: string,
  stat: { readonly size: number | bigint; readonly mode: number | bigint },
): ResourceDescriptor {
  return {
    path,
    kind: "file",
    size: Number(stat.size),
    executable: !!(Number(stat.mode) & 0o111),
  };
}

/**
 * Malformed or unusable frontmatter degrades to the installed identity with
 * the raw text intact; only CONFIG_INVALID/INVALID_ARGUMENT parse failures
 * fall back, byte-identical to the legacy catch semantics. Anything else —
 * defects included — propagates. Field evaluation order is the legacy one:
 * name first, then description.
 */
function installedSkillText(
  rawText: string,
  fallback: { readonly name: string; readonly description: string },
) {
  const degraded = { ...fallback, rawText, markdownText: rawText };
  const program = Effect.gen(function* () {
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(rawText);
    if (!frontmatter) return degraded;
    const values = yield* parseSkillFrontmatter(frontmatter[1]!);
    const field = (name: "name" | "description", fallbackValue: string) =>
      Effect.gen(function* () {
        const value = values[name];
        if (value === undefined) return fallbackValue;
        if (typeof value !== "string" || !value.trim())
          return yield* new ConfigInvalid({ message: "SKILL.md frontmatter is invalid" });
        if (name !== "name") return value.trim();
        return yield* parseNameSegment(value.trim());
      });
    const name = yield* field("name", fallback.name);
    const description = yield* field("description", fallback.description);
    return {
      name,
      description,
      rawText,
      markdownText: rawText.slice(frontmatter[0].length),
    };
  });
  return program.pipe(
    Effect.catchTags({
      CONFIG_INVALID: () => Effect.succeed(degraded),
      INVALID_ARGUMENT: () => Effect.succeed(degraded),
    }),
  );
}

function safeTree(root: string): Effect.Effect<void, UnsupportedEntry | ReadFailed> {
  return Effect.gen(function* () {
    for (const entry of yield* Effect.tryPromise({
      try: () => readdir(root, { withFileTypes: true }),
      catch: readFailed(root),
    })) {
      const path = join(root, entry.name);
      const stat = yield* Effect.tryPromise({ try: () => lstat(path), catch: readFailed(path) });
      if (entry.name === ".git")
        return yield* new UnsupportedEntry({ message: "Skill contains a gitlink" });
      if (stat.isSymbolicLink()) {
        const target = yield* Effect.tryPromise({
          try: () => readlink(path),
          catch: readFailed(path),
        });
        if (!target || target.includes("\0") || target.startsWith("/"))
          return yield* new UnsupportedEntry({ message: "Skill contains an unsafe link" });
        const resolved = resolve(join(path, ".."), target);
        if (relative(root, resolved).startsWith(".."))
          return yield* new UnsupportedEntry({ message: "Skill contains an unsafe link" });
        const targetStat = yield* Effect.promise(() => lstat(resolved).catch(() => undefined));
        if (
          !targetStat ||
          targetStat.isSymbolicLink() ||
          (!targetStat.isFile() && !targetStat.isDirectory())
        )
          return yield* new UnsupportedEntry({ message: "Skill contains an unsafe link" });
        continue;
      }
      if (!stat.isFile() && !stat.isDirectory())
        return yield* new UnsupportedEntry({ message: "Skill contains an unsafe entry" });
      if (stat.isDirectory()) yield* safeTree(path);
    }
  });
}

export const loadInstalledSkill = Effect.fnUntraced(function* (request: {
  readonly address: SkillAddress;
}) {
  const state = yield* State;
  return yield* state.withInstalledRoot(request.address, (found) =>
    Effect.gen(function* () {
      const file = yield* safeFile(found.root, "SKILL.md");
      const metadata = yield* Effect.tryPromise({
        try: () => lstat(file),
        catch: readFailed(file),
      });
      if (metadata.size > textLimit)
        return yield* new TextTooLarge({ message: "Text exceeds limit" });
      yield* contentSignal("reader-before-read");
      const rawText = yield* decodeStrictText(
        yield* Effect.tryPromise({ try: () => readFile(file), catch: readFailed(file) }),
      );
      return {
        address: request.address,
        ...(yield* installedSkillText(rawText, found.item)),
      } satisfies LoadedInstalledSkill;
    }),
  );
});

export const listInstalledResources = Effect.fnUntraced(function* (request: {
  readonly address: SkillAddress;
}) {
  const state = yield* State;
  return yield* state.withInstalledRoot(request.address, (found) =>
    Effect.gen(function* () {
      const output: ResourceDescriptor[] = [];
      let work = 0;
      const visit = (
        root: string,
        prefix = "",
        depth = 0,
      ): Effect.Effect<void, TextTooLarge | UnsupportedEntry | ReadFailed> =>
        Effect.gen(function* () {
          if (depth > resourceDepthLimit)
            return yield* new TextTooLarge({
              message: "Resource traversal exceeds depth limit",
            });
          const entries = yield* Effect.tryPromise({
            try: () => readdir(root, { withFileTypes: true }),
            catch: readFailed(root),
          });
          for (const entry of entries.sort((left, right) =>
            Buffer.from(left.name).compare(Buffer.from(right.name)),
          )) {
            work += Buffer.byteLength(entry.name) + 64;
            if (work > resourceWorkLimit)
              return yield* new TextTooLarge({
                message: "Resource traversal exceeds work limit",
              });
            if (output.length >= resourceLimit)
              return yield* new TextTooLarge({ message: "Resource list exceeds limit" });
            const path = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (path === "SKILL.md") continue;
            const stat = yield* Effect.tryPromise({
              try: () => lstat(join(root, entry.name)),
              catch: readFailed(join(root, entry.name)),
            });
            work += 128;
            if (work > resourceWorkLimit)
              return yield* new TextTooLarge({
                message: "Resource traversal exceeds work limit",
              });
            if (entry.name === ".git")
              return yield* new UnsupportedEntry({ message: "Skill contains a gitlink" });
            if (stat.isSymbolicLink())
              return yield* new UnsupportedEntry({ message: "Skill contains a symlink" });
            if (stat.isDirectory()) {
              output.push({ path, kind: "directory" });
              yield* visit(join(root, entry.name), path, depth + 1);
            } else if (stat.isFile()) output.push(descriptor(path, stat));
            else return yield* new UnsupportedEntry({ message: "Skill contains an unsafe entry" });
          }
        });
      yield* visit(found.root);
      return output.sort((a, b) => a.path.localeCompare(b.path));
    }),
  );
});

export const readInstalledResource = Effect.fnUntraced(function* (request: {
  readonly address: SkillAddress;
  readonly path: string;
}) {
  const state = yield* State;
  return yield* state.withInstalledRoot(request.address, (found) =>
    Effect.gen(function* () {
      const { candidate: file, stat: metadata } = yield* safeEntry(found.root, request.path);
      if (!metadata) return yield* new ResourceNotFound({ message: "Resource not found" });
      const notText = (
        reason: "unsupported" | "too-large" | "binary",
        metadata: ResourceDescriptor,
      ): InstalledResourceResult => ({
        kind: "not-text" as const,
        path: request.path,
        reason,
        metadata,
      });
      if (!metadata.isFile() || metadata.isSymbolicLink())
        return notText("unsupported", {
          path: request.path,
          kind: metadata.isSymbolicLink() ? "symlink" : "directory",
        });
      const resource = descriptor(request.path, metadata);
      if (metadata.size > 1_048_576) return notText("too-large", resource);
      yield* contentSignal("reader-before-read");
      const bytes = yield* Effect.tryPromise({
        try: () => readFile(file),
        catch: readFailed(file),
      });
      if (bytes.includes(0)) return notText("binary", resource);
      // Invalid UTF-8 classifies as binary, exactly like the legacy catch;
      // a text-limit failure cannot occur after the size gate but still
      // propagates if it ever did, matching the legacy non-INVALID_UTF8 branch.
      const decoded = yield* decodeStrictText(bytes).pipe(
        Effect.catchTag("INVALID_UTF8", () => Effect.succeed(undefined)),
      );
      if (decoded === undefined) return notText("binary", resource);
      return {
        kind: "text" as const,
        path: request.path,
        text: decoded,
        format: request.path.endsWith(".md") ? ("markdown" as const) : ("text" as const),
      };
    }),
  );
});

export const loadSkill = Effect.fnUntraced(function* (request: LoadSkillRequest) {
  return yield* withTarget(request.selector, (found) =>
    Effect.gen(function* () {
      const text = yield* readText(found.root, "SKILL.md");
      const { name, description } = yield* installedSkillText(text, found.metadata);
      return {
        selector: request.selector,
        name,
        description,
        path: "SKILL.md" as const,
        text,
        provenance: found.provenance,
      } satisfies LoadedSkill;
    }),
  );
});

export const readResource = Effect.fnUntraced(function* (request: ReadResourceRequest) {
  return yield* withTarget(request.selector, (found) =>
    Effect.gen(function* () {
      yield* contentSignal("reader-before-read");
      return {
        selector: request.selector,
        path: request.path,
        text: yield* readText(found.root, request.path),
        provenance: found.provenance,
      } satisfies ReadResourceResult;
    }),
  );
});

// Downloads surface native I/O failures as typed writes carrying the errno
// pair. The handle closes before publication, while the temporary name stays
// owned until the rename settles.
const publishDownload = Effect.fnUntraced(function* (
  temporary: string,
  output: string,
  bytes: Uint8Array,
) {
  const stage = Effect.acquireUseRelease(
    Effect.tryPromise({ try: () => open(temporary, "wx", 0o600), catch: writeFailed(temporary) }),
    (file) =>
      Effect.gen(function* () {
        const owner = yield* Effect.tryPromise({
          try: () => file.stat({ bigint: true }),
          catch: writeFailed(temporary),
        });
        const stillOwned = async () => {
          const current = await lstat(temporary, { bigint: true });
          return current.dev === owner.dev && current.ino === owner.ino;
        };
        // A late rename error can arrive after another writer has reused the name.
        const discard = Effect.promise(async () => {
          if (await stillOwned()) await unlink(temporary);
        });
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit) ? Effect.ignoreCause(discard) : Effect.void,
        );
        yield* Effect.tryPromise({
          try: () => file.writeFile(bytes),
          catch: writeFailed(temporary),
        });
        yield* Effect.tryPromise({ try: () => file.sync(), catch: writeFailed(temporary) });
        return stillOwned;
      }),
    (file) => Effect.tryPromise({ try: () => file.close(), catch: writeFailed(temporary) }),
  );
  // Deliver a pending cancellation after close and before starting rename.
  const stillOwned = yield* Effect.uninterruptible(stage);
  if (!(yield* Effect.tryPromise({ try: stillOwned, catch: writeFailed(temporary) })))
    return yield* new WriteFailed({ message: "Output temporary file changed" });
  yield* Effect.uninterruptible(
    Effect.tryPromise({ try: () => rename(temporary, output), catch: writeFailed(output) }),
  );
}, Effect.scoped);

export const downloadResource = Effect.fnUntraced(function* (request: DownloadResourceRequest) {
  const found = yield* withTarget(request.selector, (found) =>
    Effect.gen(function* () {
      const file = yield* safeFile(found.root, request.path);
      const bytes = yield* Effect.tryPromise({
        try: () => readFile(file),
        catch: readFailed(file),
      });
      return { ...found, bytes };
    }),
  );
  const bytes = found.bytes;
  const output = resolve(request.output);
  const parent = resolve(output, "..");
  const parentStat = yield* Effect.promise(() => lstat(parent).catch(() => undefined));
  if (!parentStat?.isDirectory() || parentStat.isSymbolicLink())
    return yield* new WriteFailed({ message: "Output parent is unsafe" });
  if (within(found.root, output))
    return yield* new WriteFailed({ message: "Output cannot replace installed content" });
  const existing = yield* Effect.promise(() => lstat(output).catch(() => undefined));
  if (existing && (!request.force || !existing.isFile() || existing.isSymbolicLink()))
    return yield* new DestinationExists({ message: "Output already exists" });
  const temporary = join(parent, `.${crypto.randomUUID()}.tmp`);
  yield* publishDownload(temporary, output, bytes);
  return {
    selector: request.selector,
    path: request.path,
    output: request.output,
    bytesWritten: bytes.byteLength,
    provenance: found.provenance,
  } satisfies DownloadResourceResult;
});

// The snapshot stays pinned through the copy. The run root outlives child cleanup.
export const runSkill = Effect.fnUntraced(function* (request: RunSkillRequest) {
  const state = yield* State;
  return yield* state.withRunRoot((runRoot) =>
    Effect.gen(function* () {
      yield* withTarget(request.selector, (found) =>
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () =>
              cp(found.root, runRoot, {
                recursive: true,
                dereference: false,
                errorOnExist: true,
              }),
            catch: writeFailed(runRoot),
          }).pipe(Effect.uninterruptible);
          yield* safeTree(runRoot);
          yield* safeFile(runRoot, "SKILL.md");
        }),
      );
      const result = yield* runInteractiveProcess({ cmd: request.argv, cwd: runRoot });
      return { selector: request.selector, ...result } satisfies RunSkillResult;
    }),
  );
});
