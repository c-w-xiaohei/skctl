import { Schema } from "effect";
import { format } from "oxfmt";
import {
  userConfigSchema,
  projectConfigSchema,
  reusableConfigSchema,
  schemaId,
} from "../packages/skill-core/src/config/schema";

const definitions = {
  userConfig: userConfigSchema.annotate({ identifier: "userConfig" }),
  projectConfig: projectConfigSchema.annotate({ identifier: "projectConfig" }),
  localConfig: projectConfigSchema.annotate({ identifier: "localConfig" }),
  reusableConfig: reusableConfigSchema.annotate({ identifier: "reusableConfig" }),
};
// Strictness is part of the document: generation uses the same error mode as runtime decoding.
const document_ = Schema.toJsonSchemaDocument(Schema.Union(Object.values(definitions)), {
  onExcessProperty: "error",
});
const persistedConfigSchema = {
  $id: schemaId,
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $comment:
    "Only the user/global file may contain network. Runtime selects the schema by owner scope; the editor root accepts any document form. Custom proxy URL validation is represented by its format annotation.",
  ...document_.schema,
  $defs: document_.definitions,
};
const sort = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sort)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, sort(item)]),
        )
      : value;
const path = "packages/skill-core/schema/skctl.schema.json";
const formatted = await format(
  path,
  JSON.stringify(sort(persistedConfigSchema)),
  await Bun.file(new URL("../.oxfmtrc.json", import.meta.url)).json(),
);
if (formatted.errors.length) throw new Error("Cannot format generated Config schema");
export const schemaJson = formatted.code;

const mode = import.meta.main ? process.argv[2] : undefined;

if (mode === "write") {
  await Bun.write(path, schemaJson);
} else if (mode === "check") {
  const actual = await Bun.file(path).text();
  if (actual !== schemaJson) {
    throw new Error(`${path} does not match the Effect Schema source; run bun run schema:write`);
  }
} else if (import.meta.main) {
  throw new Error("usage: bun scripts/schema.ts <write|check>");
}
