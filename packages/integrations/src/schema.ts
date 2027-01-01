import { Effect, Schema } from "effect";
import { isAbsolute } from "node:path";

const path = Schema.String.check(
  Schema.makeFilter((input) => isAbsolute(input) || "Expected an absolute path"),
);
export const targetSchema = Schema.Struct({
  environment: Schema.Struct({
    harness: Schema.Literals(["codex", "opencode"]),
    configDirectory: Schema.optional(path),
    executable: Schema.optional(path),
  }),
  scope: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("global") }),
    Schema.Struct({ kind: Schema.Literal("project"), directory: path }),
  ]),
  workingDirectory: Schema.optional(path),
});
export type IntegrationTarget = typeof targetSchema.Type;
export const mechanismSchema = Schema.Literals(["codex-hooks", "opencode-v2", "default"]);
export type Mechanism = typeof mechanismSchema.Type;
export const entrySchema = Schema.Struct({
  mechanism: mechanismSchema,
  file: path,
  status: Schema.Literals(["current", "outdated", "modified", "conflict", "missing-artifact"]),
  inherited: Schema.Boolean,
  selected: Schema.Literals(["selected", "shadowed", "unknown"]),
  artifact: Schema.optional(path),
});
export type IntegrationEntry = typeof entrySchema.Type;
export const diagnosticSchema = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  file: Schema.optional(Schema.String),
});
export type IntegrationDiagnostic = typeof diagnosticSchema.Type;
export const inspectionSchema = Schema.Struct({
  target: targetSchema,
  recommended: Schema.NullOr(mechanismSchema),
  selectionReason: Schema.String,
  entries: Schema.mutable(Schema.Array(entrySchema)),
  candidates: Schema.mutable(Schema.Array(path)),
  revision: Schema.String,
  cli: Schema.NullOr(Schema.String),
  diagnostics: Schema.mutable(Schema.Array(diagnosticSchema)),
  nextSteps: Schema.mutable(Schema.Array(Schema.String)),
});
export type IntegrationInspection = typeof inspectionSchema.Type;
export const requestSchema = Schema.Struct({
  target: targetSchema,
  entry: Schema.optional(Schema.Struct({ mechanism: mechanismSchema, file: path })),
  expected: Schema.optional(Schema.String),
  acknowledgeFileImpact: Schema.Boolean.pipe(
    Schema.optional,
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
});
export type MutationRequest = typeof requestSchema.Encoded;

export interface OperationOptions {
  readonly signal?: AbortSignal;
}

export const changeSchema = Schema.Struct({
  outcome: Schema.Literals(["unchanged", "blocked", "cancelled", "applied", "indeterminate"]),
  action: Schema.Literals(["connect", "disconnect"]),
  mechanism: Schema.NullOr(mechanismSchema),
  file: Schema.optional(path),
  backup: Schema.optional(path),
  diagnostics: Schema.mutable(Schema.Array(diagnosticSchema)),
  inspection: Schema.optional(inspectionSchema),
  durability: Schema.optional(Schema.Literals(["synced", "unconfirmed"])),
});
export type IntegrationChange = typeof changeSchema.Type;

export class IntegrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly file?: string,
  ) {
    super(message);
    this.name = "IntegrationError";
  }
}

export function diagnostic(error: unknown): IntegrationDiagnostic {
  if (error instanceof IntegrationError)
    return { code: error.code, message: error.message, file: error.file };
  return {
    code: "INTEGRATION_IO",
    message: error instanceof Error ? error.message : "Integration operation failed",
  };
}

export function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new IntegrationError("CANCELLED", "Operation cancelled before committing the entry");
}
