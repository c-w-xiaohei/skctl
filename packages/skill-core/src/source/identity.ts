import { Effect, Schema } from "effect";
import { InvalidArgument } from "../errors";
import type { SourceBinding } from "./schema";
import { canonicalRemoteOriginSchema, canonicalLocalOriginSchema } from "./schema";
import type { SourceBindingView } from "./domain.schema";

export interface InternalSourceBinding extends SourceBindingView {
  readonly bindingDigest: string;
}

export interface CanonicalSourceBinding {
  readonly kind: SourceBinding["kind"];
  readonly origin: string;
  readonly root: string;
  readonly path?: string;
  readonly ref?: string;
}

/**
 * Private identities reject non-canonical values. Schema detail never enters
 * the public message; the schemas perform NFC/transport normalization.
 */
export const canonicalRemoteOrigin = Effect.fnUntraced(function* (value: string) {
  return yield* Schema.decodeUnknownEffect(canonicalRemoteOriginSchema)(value).pipe(
    Effect.mapError(() => new InvalidArgument({ message: "Invalid remote origin or credentials" })),
  );
});

export const canonicalLocalOrigin = Effect.fnUntraced(function* (value: string, base: string) {
  return yield* Schema.decodeUnknownEffect(canonicalLocalOriginSchema)({ value, base }).pipe(
    Effect.mapError(() => new InvalidArgument({ message: "Invalid local origin" })),
  );
});

export function bindingDigest(binding: CanonicalSourceBinding): string {
  return new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify({
        kind: binding.kind,
        origin: binding.origin,
        root: binding.root,
        ...(binding.path === undefined ? {} : { path: binding.path }),
        ...(binding.ref === undefined ? {} : { ref: binding.ref }),
      }),
    )
    .digest("hex");
}

export const parseSkillAddress = Effect.fnUntraced(function* (
  value: string,
  sourceIds: readonly string[],
) {
  const source = [...sourceIds]
    .sort((left, right) => right.length - left.length)
    .find((id) => value.startsWith(`${id}/`));
  if (!source)
    return yield* new InvalidArgument({ message: "Skill address must use a registered source ID" });
  const path = value.slice(source.length + 1);
  if (
    path.startsWith("/") ||
    (path !== "" && path.split("/").some((part) => part === "." || part === ".." || !part))
  )
    return yield* new InvalidArgument({ message: "Invalid Skill address path" });
  return { source, path };
});
