import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect";
import { nameSegmentSchema, qualifiedNameSchema } from "./schema";
import { InvalidArgument } from "../errors";

const decodeNameSegment = Schema.decodeUnknownSync(nameSegmentSchema);
const decodeQualifiedName = Schema.decodeUnknownSync(qualifiedNameSchema);

/**
 * Pure name validation. These computations are total, synchronous and small:
 * the Effect return keeps failures in the typed channel without any throw/
 * catch boundary. Callers `yield*` the result directly. Messages are byte-
 * identical to the legacy `SkctlError` throws.
 */
export function parseNameSegment(
  value: string,
  normalizeNfc = true,
): Effect.Effect<string, InvalidArgument> {
  try {
    const parsed = decodeNameSegment(value);
    if (!normalizeNfc && parsed !== value) throw new Error("not NFC");
    return Effect.succeed(parsed);
  } catch {
    return Effect.fail(new InvalidArgument({ message: "Invalid Name Segment" }));
  }
}
export function parseQualifiedName(value: string): Effect.Effect<string, InvalidArgument> {
  try {
    return Effect.succeed(decodeQualifiedName(value));
  } catch {
    return Effect.fail(new InvalidArgument({ message: "Invalid qualified name" }));
  }
}
// The split has arbitrary arity, so the transformation itself validates the
// pair shape before the two member schemas re-validate each segment. This is
// the single canonical `source:skill` decomposition: the reader batch's
// selector resolution reuses this shape rather than reimplementing the split.
export const selectorSchema = Schema.String.pipe(
  Schema.decodeTo(
    Schema.Struct({ source: qualifiedNameSchema, skill: nameSegmentSchema }),
    SchemaTransformation.transformEffect({
      decode: (value) => {
        const parts = value.split(":");
        return parts.length === 2
          ? Effect.succeed({ source: parts[0], skill: parts[1] })
          : Effect.fail(new SchemaIssue.InvalidValue({ message: "Expected a source:skill pair" }));
      },
      encode: ({ source, skill }) => Effect.succeed(`${source}:${skill}`),
    }),
  ),
);
export function parseSelector(
  value: string,
): Effect.Effect<typeof selectorSchema.Type, InvalidArgument> {
  try {
    return Effect.succeed(Schema.decodeUnknownSync(selectorSchema)(value));
  } catch {
    return Effect.fail(new InvalidArgument({ message: "Invalid Skill Selector" }));
  }
}
