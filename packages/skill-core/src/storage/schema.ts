import { isAbsolute, resolve } from "node:path";
import { Schema, SchemaTransformation } from "effect";
import { gitObjectIdSchema, gitTreeIdentitySchema } from "../source/schema";
import { processIdentitySchema } from "../runtime/process";

const name = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) => value.normalize("NFC") === value, {
    message: "Expected NFC input",
  }),
);
const path = name.check(
  Schema.makeFilter(
    (value: string) =>
      !value.includes("\0") &&
      !value.includes("\\") &&
      !value.startsWith("/") &&
      !value.split("/").some((part) => !part || part === "." || part === ".."),
    { message: "Invalid stored path" },
  ),
);
const rootPath = Schema.Union([path, Schema.Literal("")]);
export const digestSchema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const unavailable = Schema.Struct({ status: Schema.Literal("unavailable") });
const knownIdentity = Schema.Struct({
  status: Schema.Literal("known"),
  canonicalOrigin: name,
  originRelativeSkillRoot: rootPath,
});
const identity = Schema.Union([unavailable, knownIdentity]);
const legacyIdentity = Schema.Union([
  unavailable,
  Schema.Struct({ ...knownIdentity.fields, originRelativeSkillRoot: path }),
]);
const common = {
  source: name,
  path,
  name,
  description: name,
  digest: digestSchema,
  bindingDigest: digestSchema,
};
const local = {
  kind: Schema.Literal("local"),
  root: Schema.String.check(
    Schema.makeFilter((value: string) => isAbsolute(value) && resolve(value) === value, {
      message: "Expected an absolute normalized root",
    }),
  ),
};
const remote = { kind: Schema.Literal("remote"), treeIdentity: Schema.optionalKey(Schema.Never) };
const exact = {
  adoptedRevision: gitObjectIdSchema,
  revisionStatus: Schema.optionalKey(Schema.Never),
};
const unresolved = {
  revisionStatus: Schema.Literal("unresolved"),
  adoptedRevision: Schema.optionalKey(Schema.Never),
};
const v1 = Schema.Union([
  Schema.Struct({ ...common, ...local, identityEvidence: Schema.optionalKey(Schema.Never) }),
  Schema.Struct({
    ...common,
    ...remote,
    ...exact,
    identityEvidence: Schema.optionalKey(Schema.Never),
  }),
]);
const v2Common = { ...common, identityEvidence: legacyIdentity };
const v2 = Schema.Union([
  Schema.Struct({ ...v2Common, ...local }),
  Schema.Struct({ ...v2Common, ...remote, ...exact }),
  Schema.Struct({ ...v2Common, ...remote, ...unresolved }),
]);
const v3Common = { ...common, path: rootPath, identityEvidence: identity };
const legacyMaterializationSchema = Schema.Union([
  Schema.Struct({ ...v3Common, ...local }),
  Schema.Struct({ ...v3Common, ...remote, ...exact }),
  Schema.Struct({ ...v3Common, ...remote, ...unresolved }),
  Schema.Struct({
    ...v3Common,
    ...remote,
    ...exact,
    identityEvidence: knownIdentity,
    treeIdentity: gitTreeIdentitySchema,
  }),
]);
export const snapshotIdSchema = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/),
);
const installed = {
  source: name,
  path: rootPath,
  name,
  description: name,
  bindingDigest: digestSchema,
  identityEvidence: identity,
};
export const materializationSchema = Schema.Union([
  Schema.Struct({ ...installed, ...local }),
  Schema.Struct({
    ...installed,
    kind: Schema.Literal("remote"),
    snapshotId: snapshotIdSchema,
    ...exact,
    treeIdentity: Schema.optionalKey(gitTreeIdentitySchema),
  }),
  Schema.Struct({
    ...installed,
    kind: Schema.Literal("remote"),
    snapshotId: snapshotIdSchema,
    ...unresolved,
    treeIdentity: Schema.optionalKey(Schema.Never),
  }),
]);
const configRecord = Schema.Struct({ commit: gitObjectIdSchema, digest: digestSchema });
const stateFields = {
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  configs: Schema.Record(name, configRecord),
};
export const stateSchema = Schema.Union([
  Schema.Struct({ ...stateFields, version: Schema.Literal(1), installed: Schema.Array(v1) }),
  Schema.Struct({ ...stateFields, version: Schema.Literal(2), installed: Schema.Array(v2) }),
  Schema.Struct({
    ...stateFields,
    version: Schema.Literal(3),
    installed: Schema.Array(legacyMaterializationSchema),
  }),
  Schema.Struct({
    ...stateFields,
    version: Schema.Literal(4),
    installed: Schema.Array(materializationSchema),
  }),
]);
export type IdentityEvidence = typeof identity.Type;
export type PrivateState = Readonly<Extract<typeof stateSchema.Type, { version: 4 }>>;
export type InstalledMaterialization = PrivateState["installed"][number];
export type StateContents = Readonly<Pick<PrivateState, "configs">> & {
  readonly installed: readonly InstalledMaterialization[];
};
export type RemoteInstalledMaterialization = Extract<InstalledMaterialization, { kind: "remote" }>;

const extended = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const transactionTarget = Schema.StructWithRest(
  Schema.Struct({
    target: Schema.String,
    stage: Schema.String,
    exists: Schema.Boolean,
    old: Schema.NullOr(digestSchema),
    next: digestSchema,
  }),
  extended,
);
export const transactionSchema = Schema.StructWithRest(
  Schema.Struct({
    status: Schema.Literals(["prepared", "committed"]),
    targets: Schema.Array(transactionTarget),
    state: Schema.optionalKey(
      Schema.StructWithRest(
        Schema.Struct({
          target: Schema.String,
          expected: Schema.Int,
          next: Schema.Int,
        }),
        extended,
      ),
    ),
  }),
  extended,
);
export type Transaction = typeof transactionSchema.Type;
export type TransactionTarget = Transaction["targets"][number];

const processOwner = { ...processIdentitySchema.fields, nonce: Schema.String };
export const lockOwnerSchema = Schema.StructWithRest(Schema.Struct(processOwner), extended);
export type LockOwner = typeof lockOwnerSchema.Type;

const snapshotUseIdentity = Schema.StructWithRest(
  Schema.Struct({
    ...processOwner,
    snapshotId: snapshotIdSchema,
    digest: Schema.optionalKey(Schema.Never),
  }),
  extended,
);
const legacySnapshotUseInput = Schema.StructWithRest(
  Schema.Struct({
    ...processOwner,
    digest: digestSchema,
    snapshotId: Schema.optionalKey(Schema.Never),
  }),
  extended,
);
const legacySnapshotUse = legacySnapshotUseInput.pipe(
  Schema.decodeTo(
    Schema.StructWithRest(
      Schema.Struct({ ...processOwner, snapshotId: snapshotIdSchema }),
      extended,
    ),
    SchemaTransformation.transform({
      decode: (value) => {
        const { digest, ...owner } = value;
        return { ...owner, snapshotId: digest };
      },
      encode: (value) => {
        const { snapshotId, ...owner } = value;
        return { ...owner, digest: snapshotId };
      },
    }),
  ),
);
export const snapshotUseSchema = Schema.Union([snapshotUseIdentity, legacySnapshotUse]);
export type SnapshotUse = typeof snapshotUseSchema.Type;
export const tombstoneOwnerSchema = Schema.StructWithRest(
  Schema.Struct({ ...processOwner, startToken: Schema.String }),
  extended,
);
export type TombstoneOwner = typeof tombstoneOwnerSchema.Type;
