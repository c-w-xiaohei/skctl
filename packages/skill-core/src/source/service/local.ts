import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect, Result } from "effect";
import { TextTooLarge } from "../../errors";
import { ProviderIntegrityFailed, ProviderUnavailable, SourceNotFound } from "../errors";
import { assertPath } from "../../storage/files";
import { TransactionConflict, describeErrno } from "../../storage/errors";
import type { DiscoveredSkillCandidate, SourceBindingView } from "../domain.schema";
import type { Diagnostic } from "../../shared";
import { collectCandidate, joinSourcePath, skillMetadata, validateSkillPaths } from "./skills";

const unavailable = (path: string) => (error: unknown) => {
  const reason = describeErrno(error);
  return new ProviderUnavailable({
    message: `Local Source cannot be read: ${path}${reason ? ` (${reason})` : ""}`,
  });
};

export const readLocalFile = (path: string) =>
  Effect.tryPromise({ try: (signal) => readFile(path, { signal }), catch: unavailable(path) });

export const localStat = (path: string) =>
  Effect.tryPromise({
    try: () =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }),
    catch: unavailable(path),
  });

export const localBoundary = Effect.fnUntraced(function* (binding: SourceBindingView) {
  let root = resolve(binding.origin);
  yield* assertPath(root, "directory", true);
  for (const part of ["", ...binding.root.split("/").filter(Boolean)]) {
    if (part) root = join(root, part);
    const value = yield* localStat(root);
    if (!value) return undefined;
    if (!value.isDirectory() || value.isSymbolicLink())
      return yield* new ProviderIntegrityFailed({ message: "Local Source prefix is unsafe" });
  }
  return root;
});

export const inspectLocal = Effect.fnUntraced(function* (binding: SourceBindingView, path: string) {
  yield* validateSkillPaths([path]);
  let root = yield* localBoundary(binding);
  if (!root) return { status: "missing" } as const;
  const parts = path.split("/").filter(Boolean);
  for (let index = 0; ; index++) {
    const value = yield* localStat(root);
    if (!value) return { status: "missing" } as const;
    if (!value.isDirectory() || value.isSymbolicLink())
      return { status: "not-skill-root" } as const;
    const file = join(root, "SKILL.md");
    const marker = yield* localStat(file);
    if (index < parts.length) {
      if (marker?.isFile() && !marker.isSymbolicLink())
        return { status: "not-skill-root" } as const;
      root = join(root, parts[index]!);
      continue;
    }
    if (!marker?.isFile() || marker.isSymbolicLink()) return { status: "not-skill-root" } as const;
    if (yield* localStat(join(root, ".git")))
      return yield* new ProviderIntegrityFailed({ message: "Local Skill contains a gitlink" });
    const bytes = yield* readLocalFile(file);
    const parsed = yield* Effect.result(skillMetadata(bytes));
    if (Result.isFailure(parsed))
      return { status: "malformed" as const, marker: bytes.toString("utf8") };
    if (!bytes.equals(yield* readLocalFile(file)))
      return yield* new TransactionConflict({ message: "Local marker changed during inspection" });
    return { status: "present" as const, path, root, ...parsed.success };
  }
});

export const discoverLocal = Effect.fnUntraced(function* (binding: SourceBindingView) {
  const boundary = yield* localBoundary(binding);
  if (!boundary) return yield* new SourceNotFound({ message: "Local Source is missing" });
  const candidates: DiscoveredSkillCandidate[] = [];
  const diagnostics: Diagnostic[] = [];
  const walk = Effect.fnUntraced(function* (
    root: string,
    path: string,
    depth: number,
  ): Effect.fn.Return<void, ProviderUnavailable | TextTooLarge> {
    if (depth > 32 || candidates.length > 10_000)
      return yield* new TextTooLarge({ message: "Discovery limit exceeded" });
    const marker = join(root, "SKILL.md");
    const value = yield* localStat(marker);
    if (value?.isFile() && !value.isSymbolicLink()) {
      yield* collectCandidate(candidates, diagnostics, path, marker, yield* readLocalFile(marker));
      return;
    }
    const entries = yield* Effect.tryPromise({
      try: () => readdir(root, { withFileTypes: true }),
      catch: unavailable(root),
    });
    for (const entry of entries.sort((a, b) => Buffer.from(a.name).compare(Buffer.from(b.name))))
      if (entry.isDirectory() && !entry.isSymbolicLink())
        yield* walk(join(root, entry.name), joinSourcePath(path, entry.name), depth + 1);
  });
  yield* walk(boundary, "", 0);
  return { candidates, diagnostics };
});
