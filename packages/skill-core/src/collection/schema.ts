import { Schema, SchemaTransformation } from "effect";
import { skillAddressSchema } from "../source/schema";

export const nameSegmentSchema = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.makeFilter(
        (value) =>
          !!value &&
          ![".", ".."].includes(value) &&
          Buffer.byteLength(value) <= 128 &&
          ![...value].some(
            (character) =>
              /\s/u.test(character) ||
              character.codePointAt(0)! < 32 ||
              character.codePointAt(0) === 127 ||
              ":\\/#".includes(character),
          ),
        { message: "Invalid Name Segment" },
      ),
    ),
    SchemaTransformation.transform({
      decode: (value) => value.normalize("NFC"),
      encode: (value) => value,
    }),
  ),
);

// One transformation declared with the readonly array type it actually crosses;
// the return trip flips the same object instead of repeating it.
const segmentsTransformation = SchemaTransformation.transform<readonly string[], string>({
  decode: (value) => value.split("/"),
  encode: (segments) => segments.join("/"),
});
export const qualifiedNameSchema = Schema.String.pipe(
  Schema.decodeTo(Schema.Array(nameSegmentSchema), segmentsTransformation),
  Schema.decodeTo(Schema.String, segmentsTransformation.flip()),
);

export const referenceSchema = Schema.Struct({
  collection: Schema.String,
  description: Schema.String,
});
export const collectionSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  instructions: Schema.optionalKey(Schema.String),
  members: Schema.optionalKey(Schema.Record(Schema.String, skillAddressSchema)),
  links: Schema.optionalKey(Schema.Array(Schema.String)),
  references: Schema.optionalKey(Schema.Record(Schema.String, referenceSchema)),
});

export type CollectionDeclaration = typeof collectionSchema.Type;
export type CollectionReference = typeof referenceSchema.Type;
