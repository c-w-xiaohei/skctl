import {
  agentConfigSchema,
  configSchemaFor,
  reusableConfigSchema,
  type AgentConfigDocument,
  type ConfigDocument,
  type ConfigLevel,
  type ReusableConfigDocument,
} from "./schema";
import { Effect, Schema, SchemaIssue } from "effect";
import { lstat, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { applyEdits, modify, parse, parseTree, type Node, type ParseError } from "jsonc-parser";
import type { SourceBinding } from "../source/schema";
import { sourceRootSchema } from "../source/schema";
import type { Diagnostic } from "../shared";
import { TextTooLarge } from "../errors";
import { describeErrno } from "../storage/errors";
import { canonicalLocalOrigin, canonicalRemoteOrigin } from "../source/identity";
import { parseQualifiedName } from "../collection/names";
import { textLimit } from "../content/text";
import { ConfigInvalid, ConfigSymlink, InvalidUtf8 } from "./errors";

let configReadHook: ((path: string) => void) | undefined;
/** Test-only observation of concrete Config bytes captured for one workspace projection. */
export function setConfigReadHookForTest(next?: (path: string) => void) {
  configReadHook = next;
}
export type DocumentScope = ConfigLevel | "reusable";

// Config documents consume their decoded output directly. The decoded key order
// is the schema declaration order, which matches the order the previous schemas
// produced, so baselines that hash serialized declarations stay byte-stable.
const strict = { onExcessProperty: "error" } as const;
// Excess keys are tagged structurally at the leaf; the formatter carries the
// offending key in the issue path, so the message can name it in place.
const invalidKey = "Invalid key";
const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) =>
    issue._tag === "UnexpectedKey" ? invalidKey : SchemaIssue.defaultLeafHook(issue),
});

/** Strict membership test: excess keys are rejected exactly like file decoding. */
export function decodeConfigDocument(
  value: unknown,
  scope: DocumentScope,
): ConfigDocument | undefined {
  try {
    return Schema.decodeUnknownSync(configSchemaFor(scope), strict)(value);
  } catch {
    return undefined;
  }
}

const unreadable = (path: string) => (error: unknown) => {
  const reason = describeErrno(error);
  return new ConfigInvalid({
    message: `Configuration cannot be read: ${path}${reason ? ` (${reason})` : ""}`,
  });
};

const lstatDocument = (path: string) =>
  Effect.tryPromise({
    try: () =>
      lstat(path).catch((error: NodeJS.ErrnoException) =>
        error.code === "ENOENT" ? undefined : Promise.reject(error),
      ),
    catch: unreadable(path),
  });

const readDocumentBytes = (path: string) =>
  Effect.tryPromise({
    try: () => readFile(path),
    catch: unreadable(path),
  });

export type DocumentFailure = ConfigInvalid | ConfigSymlink | InvalidUtf8 | TextTooLarge;

/** Only ENOENT is an empty document; every other read failure is a typed failure so a write never overwrites a configuration it could not read. */
const readConfigText: (
  path: string,
) => Effect.Effect<string | undefined, ConfigInvalid | ConfigSymlink | InvalidUtf8 | TextTooLarge> =
  Effect.fnUntraced(function* (path) {
    const stat = yield* lstatDocument(path);
    if (!stat) return undefined;
    if (!stat.isFile() || stat.isSymbolicLink())
      return yield* new ConfigSymlink({
        message: `Configuration file is not an ordinary file: ${path}`,
      });
    const bytes = yield* readDocumentBytes(path);
    configReadHook?.(path);
    if (bytes.byteLength > textLimit)
      return yield* new TextTooLarge({ message: "Configuration exceeds text limit" });
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return yield* new InvalidUtf8({ message: "Configuration is not UTF-8" });
    }
  });

const strictDecode = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
  path: string,
): Effect.Effect<S["Type"], ConfigInvalid> =>
  Effect.gen(function* () {
    let output: S["Type"];
    try {
      output = Schema.decodeUnknownSync(schema, strict)(value);
    } catch (error) {
      if (!Schema.isSchemaError(error)) throw error;
      const issue = standardIssues(error.issue).issues[0];
      const pointer = issue?.path?.map((segment) => `/${pointerSegment(String(segment))}`).join("");
      const message =
        issue?.message === invalidKey && issue.path?.length
          ? `Invalid key: Expected no "${String(issue.path[issue.path.length - 1])}"`
          : (issue?.message ?? "is invalid");
      return yield* invalidConfig(path, `Configuration ${message}`, pointer);
    }
    return output;
  });

const validateAgentKeys = (
  output: AgentConfigDocument,
  path: string,
): Effect.Effect<AgentConfigDocument, ConfigInvalid> =>
  Effect.gen(function* () {
    for (const id of Object.keys(output.collections ?? {}))
      yield* validateName(id, `/collections/${pointerSegment(id)}`, path);
    for (const alias of Object.keys(output.skills ?? {}))
      yield* validateName(alias, `/skills/${pointerSegment(alias)}`, path);
    return output;
  });

/** Missing files decode to an empty document; only existing files face syntax and safety rules. */
export const document: (
  path: string,
  scope: DocumentScope,
) => Effect.Effect<ConfigDocument, DocumentFailure> = Effect.fnUntraced(function* (path, scope) {
  const text = yield* readConfigText(path);
  if (text === undefined) return {};
  return yield* parseDocument(text, path, scope);
});

export const parseDocument: (
  text: string,
  path: string,
  scope: DocumentScope,
) => Effect.Effect<ConfigDocument, ConfigInvalid> = Effect.fnUntraced(
  function* (text, path, scope) {
    const errors: ParseError[] = [];
    const value: unknown = parse(text, errors, { allowTrailingComma: true });
    if (errors.length)
      return yield* invalidConfig(
        path,
        "Configuration syntax is invalid",
        `/@${errors[0]!.offset}`,
      );
    const output = yield* strictDecode(configSchemaFor(scope), value, path);
    yield* validateDocumentNames(output, path);
    yield* validateDocumentBindings(output, path, scope === "reusable");
    return output;
  },
);

/** Text beside the parsed document, so byte-level checks and projection can never diverge. */
export const agentDocumentText: (
  path: string,
) => Effect.Effect<
  { readonly text: string; readonly value: AgentConfigDocument } | undefined,
  DocumentFailure
> = Effect.fnUntraced(function* (path) {
  const text = yield* readConfigText(path);
  if (text === undefined) return undefined;
  return { text, value: yield* validateAgentDocumentText(text, path) };
});

/** The write path runs this on the final edited text, so a malformed edit can never reach the transaction. */
export const validateAgentDocumentText: (
  text: string,
  path: string,
) => Effect.Effect<AgentConfigDocument, ConfigInvalid> = Effect.fnUntraced(function* (text, path) {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length)
    return yield* invalidConfig(path, "Configuration syntax is invalid", `/@${errors[0]!.offset}`);
  const output = yield* strictDecode(agentConfigSchema, value, path);
  return yield* validateAgentKeys(output, path);
});

export function invalidConfig(
  path: string,
  message: string,
  pointer?: string,
  related?: Diagnostic["related"],
): ConfigInvalid {
  return new ConfigInvalid({
    message,
    diagnostics: [
      {
        code: "CONFIG_INVALID",
        severity: "warning",
        message,
        location: { file: path, ...(pointer ? { pointer } : {}) },
        ...(related ? { related } : {}),
      },
    ],
  });
}

// parseQualifiedName already returns an Effect; a name failure is validated
// input evidence and downgrades to the document-invalid diagnostic here.
const validateName = (id: string, pointer: string, path: string) =>
  parseQualifiedName(id).pipe(
    Effect.catchTag("INVALID_ARGUMENT", (error) =>
      Effect.fail(invalidConfig(path, error.message, pointer)),
    ),
  );

export const validateDocumentNames: (
  value: ConfigDocument,
  path: string,
) => Effect.Effect<void, ConfigInvalid> = Effect.fnUntraced(function* (value, path) {
  for (const id of Object.keys(value.sources ?? {}))
    yield* validateName(id, `/sources/${pointerSegment(id)}`, path);
  for (const id of Object.keys(value.configSources ?? {}))
    yield* validateName(id, `/configSources/${pointerSegment(id)}`, path);
  for (const id of Object.keys(value.collections ?? {}))
    yield* validateName(id, `/collections/${pointerSegment(id)}`, path);
  for (const [index, id] of (value.use ?? []).entries())
    yield* validateName(id, `/use/${index}`, path);
});

export function pointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}
export function bindingProblemPointer(binding: SourceBinding, pointer: string): string {
  if (binding.kind === "local") return `${pointer}/path`;
  return `${pointer}/origin`;
}

// canonicalLocalOrigin/canonicalRemoteOrigin are already Effects owned by the
// source batch; they compose directly and their fixed messages are unchanged.
const canonicalOrigin = (binding: SourceBinding, file: string) => {
  if (binding.kind === "local") return canonicalLocalOrigin(binding.path, dirname(file));
  const origin =
    binding.kind === "github" && binding.origin.match(/^[^/]+\/[^/]+$/u)
      ? `https://github.com/${binding.origin}`
      : binding.origin;
  return canonicalRemoteOrigin(origin);
};

const validateBinding = (
  binding: SourceBinding,
  file: string,
  pointer: string,
): Effect.Effect<void, ConfigInvalid> =>
  Effect.gen(function* () {
    yield* validateSourceRoot(binding.root).pipe(
      Effect.catchTag("CONFIG_INVALID", (error) =>
        Effect.fail(invalidConfig(file, error.message, `${pointer}/root`)),
      ),
    );
    yield* canonicalOrigin(binding, file).pipe(
      Effect.catchTag("INVALID_ARGUMENT", (error) =>
        Effect.fail(invalidConfig(file, error.message, bindingProblemPointer(binding, pointer))),
      ),
    );
  });

export const validateDocumentBindings: (
  value: ConfigDocument,
  file: string,
  reusable: boolean,
) => Effect.Effect<void, ConfigInvalid> = Effect.fnUntraced(function* (value, file, reusable) {
  for (const [id, binding] of Object.entries(value.sources ?? {})) {
    const pointer = `/sources/${pointerSegment(id)}`;
    if (reusable) {
      yield* validateSourceRoot(binding.root).pipe(
        Effect.catchTag("CONFIG_INVALID", (error) =>
          Effect.fail(invalidConfig(file, error.message, `${pointer}/root`)),
        ),
      );
    } else yield* validateBinding(binding, file, pointer);
  }
  if (reusable) return;
  for (const [id, binding] of Object.entries(value.configSources ?? {}))
    yield* validateBinding(binding, file, `/configSources/${pointerSegment(id)}`);
});

export function validateSourceRoot(root: string): Effect.Effect<void, ConfigInvalid> {
  return Schema.is(sourceRootSchema)(root)
    ? Effect.void
    : Effect.fail(new ConfigInvalid({ message: "Source Root must be a relative normalized path" }));
}

/** Remote Config bytes use the reusable scope; unknown keys are rejected like any other scope. */
export const validateConfigBytes: (
  bytes: Uint8Array,
) => Effect.Effect<ReusableConfigDocument, ConfigInvalid | InvalidUtf8 | TextTooLarge> =
  Effect.fnUntraced(function* (bytes) {
    const text = yield* decodeConfig(bytes, "Remote Config");
    const errors: ParseError[] = [];
    const value: unknown = parse(text, errors, { allowTrailingComma: true });
    let output: ReusableConfigDocument | undefined;
    if (!errors.length) {
      try {
        output = Schema.decodeUnknownSync(reusableConfigSchema, strict)(value);
      } catch (error) {
        if (!Schema.isSchemaError(error)) throw error;
      }
    }
    if (!output) return yield* new ConfigInvalid({ message: "Invalid Remote Config" });
    yield* validateDocumentNames(output, "Remote Config");
    yield* validateDocumentBindings(output, "Remote Config", true);
    return output;
  });

export function edit(text: string, path: (string | number)[], value: unknown) {
  return applyEdits(
    text,
    modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }),
  );
}

/** `parse` collapses duplicates silently, so ambiguity must be detected on the parse tree. */
function firstDuplicateKey(root: Node | undefined): string | undefined {
  if (!root) return undefined;
  if (root.type === "object") {
    const keys = new Set<string>();
    for (const property of root.children ?? []) {
      const key = property.children?.[0]?.value as string;
      if (keys.has(key)) return key;
      keys.add(key);
    }
  }
  for (const child of root.children ?? []) {
    const duplicate = firstDuplicateKey(child);
    if (duplicate !== undefined) return duplicate;
  }
  return undefined;
}

export function rejectDuplicates(text: string, file: string): Effect.Effect<void, ConfigInvalid> {
  const root = parseTree(text, [], { allowTrailingComma: true });
  return firstDuplicateKey(root) !== undefined
    ? Effect.fail(new ConfigInvalid({ message: `Duplicate JSONC key in ${file}` }))
    : Effect.void;
}

/** One call so no write path can validate the schema while forgetting the duplicates. */
export const validateAgentDocumentFinal: (
  text: string,
  path: string,
) => Effect.Effect<AgentConfigDocument, ConfigInvalid> = Effect.fnUntraced(function* (text, path) {
  yield* rejectDuplicates(text, path);
  return yield* validateAgentDocumentText(text, path);
});

export function decodeConfig(
  bytes: Uint8Array,
  path: string,
): Effect.Effect<string, InvalidUtf8 | TextTooLarge> {
  if (bytes.byteLength > textLimit)
    return Effect.fail(new TextTooLarge({ message: "Configuration exceeds text limit" }));
  try {
    return Effect.succeed(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return Effect.fail(new InvalidUtf8({ message: `Configuration is not UTF-8: ${path}` }));
  }
}
