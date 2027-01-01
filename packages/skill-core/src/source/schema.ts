import { Schema, SchemaTransformation } from "effect";
import { isAbsolute, normalize, resolve } from "node:path";

export const sourceRootSchema = Schema.String.check(
  Schema.makeFilter(
    (root) =>
      !isAbsolute(root) &&
      !root.includes("\\") &&
      !root.split("/").some((part) => part === "." || part === ".." || (!part && root !== "")),
    { message: "Source Root must be a relative normalized path" },
  ),
);

const remoteOriginCheck = Schema.makeFilter(
  (value: string) => {
    try {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  },
  { message: "Remote origin must not contain credentials" },
);
export const canonicalRemoteOriginSchema = Schema.String.check(remoteOriginCheck).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => {
        const url = new URL(value);
        const path =
          url.pathname.length > 1 && url.pathname.endsWith("/")
            ? url.pathname.slice(0, -1)
            : url.pathname;
        return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${path}`;
      },
      encode: (canonical) => canonical,
    }),
  ),
);

export const canonicalLocalOriginInputSchema = Schema.Struct({
  value: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter((value: string) => !value.includes("\0"), {
      message: "NUL bytes are not allowed",
    }),
  ),
  base: Schema.String,
});
export const canonicalLocalOriginSchema = canonicalLocalOriginInputSchema.pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: ({ value, base }) => normalize(isAbsolute(value) ? value : resolve(base, value)),
      encode: (canonical) => ({ value: canonical, base: "" }),
    }),
  ),
);

const remoteBinding = { origin: Schema.String, root: Schema.String, ref: Schema.String };
export const sourceBindingSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("local"), path: Schema.String, root: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("git"), ...remoteBinding }),
  Schema.Struct({
    kind: Schema.Literal("github"),
    owner: Schema.optionalKey(Schema.String),
    repository: Schema.optionalKey(Schema.String),
    ...remoteBinding,
  }),
]);
export const skillAddressSchema = Schema.Struct({ source: Schema.String, path: Schema.String });

export type SourceBinding = typeof sourceBindingSchema.Type;
export type SkillAddress = typeof skillAddressSchema.Type;

export const gitObjectIdSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
export const gitTreeIdentitySchema = Schema.Struct({
  objectFormat: Schema.Literal("sha1"),
  objectId: gitObjectIdSchema,
});
export type GitTreeIdentity = typeof gitTreeIdentitySchema.Type;
