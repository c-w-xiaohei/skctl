import { isAlias, isMap, parseDocument, visit } from "yaml";
import { Effect, Schema, SchemaIssue } from "effect";
import { TextTooLarge } from "../errors";
// OWNER: workspace batch — config/errors.ts is the single definition site of
// ConfigInvalid and InvalidUtf8 (state-api.md's read-batch note was superseded;
// the workspace candidate owns the file and storage already imports from it).
import { ConfigInvalid, InvalidUtf8 } from "../config/errors";
import { skillMetadataSchema } from "./domain.schema";

export const textLimit = 1_048_576;

/**
 * Synchronously-computed validation exposed as a lazy Effect: failure belongs
 * in the typed error channel, and every consumer of these decoders is already
 * inside an Effect composition. No I/O happens here, so evaluation stays
 * deterministic per construction. Messages are byte-identical to the legacy
 * `SkctlError` throws.
 */
export const decodeStrictText = (
  bytes: Uint8Array,
): Effect.Effect<string, TextTooLarge | InvalidUtf8> => {
  if (bytes.byteLength > textLimit)
    return Effect.fail(new TextTooLarge({ message: "Text exceeds 1048576 bytes" }));
  return Effect.suspend(() => {
    try {
      return Effect.succeed(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      );
    } catch {
      return new InvalidUtf8({ message: "Text is not valid UTF-8" });
    }
  });
};

/**
 * A bounded provider read can report real size without returning an oversized
 * buffer: the source batch downgrades a `TEXT_TOO_LARGE` carrying `byteLength`
 * into an oversized-preview verdict (source/service/preview.ts). This replaces
 * the legacy `SourceContentLimitError` subclass; the message and the limit
 * branches are unchanged.
 */
export const assertSourceContentLimit = (
  byteLength: number,
  maxBytes?: number,
): Effect.Effect<void, TextTooLarge> =>
  maxBytes !== undefined && byteLength > maxBytes
    ? Effect.fail(
        new TextTooLarge({
          message: "Source content exceeds the requested read limit",
          byteLength,
        }),
      )
    : Effect.void;

export const parseSkillFrontmatter = (
  header: string,
): Effect.Effect<Record<string, unknown>, ConfigInvalid> =>
  Effect.suspend(() => {
    const document = parseDocument(header, { uniqueKeys: true });
    if (document.errors.length || !isMap(document.contents))
      return new ConfigInvalid({ message: "SKILL.md frontmatter is invalid" });
    // Inspect YAML syntax, not punctuation inside scalar text or comments. Reject
    // aliases before toJS can expand them; anchors and explicit tags remain disallowed.
    // The visitor API is callback-shaped, so the domain instance is thrown and
    // recovered at the suspend boundary exactly like the legacy control flow;
    // any other throw escapes the suspend as a defect, also as before.
    try {
      visit(document, {
        Node(_key, node) {
          if (isAlias(node) || node.anchor || node.tag)
            throw new ConfigInvalid({
              message: "SKILL.md frontmatter cannot use YAML aliases, anchors or tags",
            });
        },
      });
    } catch (error) {
      if (error instanceof ConfigInvalid) return error;
      throw error;
    }
    // `isMap` above proves the YAML root is a mapping; toJS yields its plain object.
    return Effect.succeed(document.toJS({ maxAliasCount: 0 }) as Record<string, unknown>);
  });

export type SkillMetadata = typeof skillMetadataSchema.Type;

const firstIssueMessage = (issue: SchemaIssue.Issue): string => {
  const formatted = SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues;
  return formatted[0]?.message ?? "SKILL.md metadata is invalid";
};

/**
 * Frontmatter validation for provider-facing metadata. The schema decode runs
 * in the error channel; only the `SchemaError` carries the first formatted
 * issue message, byte-identical to the legacy catch branch. Anything the
 * decode raises outside its error channel stays a defect, as before.
 */
export const parseSkillMetadata = (text: string): Effect.Effect<SkillMetadata, ConfigInvalid> =>
  Effect.suspend(() => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
    if (!match) return new ConfigInvalid({ message: "SKILL.md frontmatter is invalid" });
    return Effect.flatMap(parseSkillFrontmatter(match[1]!), (data) =>
      Schema.decodeUnknownEffect(skillMetadataSchema)(data).pipe(
        Effect.mapError((error) => new ConfigInvalid({ message: firstIssueMessage(error.issue) })),
      ),
    );
  });
