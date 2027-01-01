import { Schema } from "effect";
import { configDeclarationOwnerSchema } from "./config/schema";
import { skillAddressSchema } from "./source/schema";

export interface OperationResult<T> {
  readonly value: T;
  readonly diagnostics: readonly Diagnostic[];
}

export const diagnosticSchema = Schema.Struct({
  code: Schema.String,
  severity: Schema.Literals(["info", "warning"]),
  message: Schema.String,
  location: Schema.optionalKey(
    Schema.Struct({ file: Schema.String, pointer: Schema.optionalKey(Schema.String) }),
  ),
  related: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        file: Schema.optionalKey(Schema.String),
        pointer: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  suggestion: Schema.optionalKey(Schema.String),
  subject: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("config"), owner: configDeclarationOwnerSchema }),
      Schema.Struct({ kind: Schema.Literal("installed-skill"), address: skillAddressSchema }),
    ]),
  ),
});
export type Diagnostic = typeof diagnosticSchema.Type;
