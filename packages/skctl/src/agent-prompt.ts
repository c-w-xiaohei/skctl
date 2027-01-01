import { TextTooLarge } from "@skctl/core";
import type { AgentBrowseProjection, AgentCatalogItem } from "@skctl/core";

const maximumPromptBytes = 64 * 1024;
const xml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

export const unavailableCatalogPrompt =
  "skctl managed catalog is unavailable for this request. Do not invent managed Skills; continue without it or report the unavailable catalog.";

/**
 * One catalog entry. A body appears only when Core marked this exact object
 * effective=body; otherwise the description renders with its reason, never a body byte.
 */
function renderEntry(item: AgentCatalogItem): { text: string; bytes: number } {
  const disclosure = item.disclosure;
  const body =
    disclosure?.effective === "body" && disclosure.body !== undefined
      ? `<body>${xml(disclosure.body)}</body>`
      : "";
  const degraded =
    disclosure && disclosure.effective === "description" && disclosure.requested === "body"
      ? `<disclosure>body unavailable: ${xml(disclosure.reason ?? "unconfirmed")}</disclosure>`
      : "";
  const text =
    item.kind === "skill"
      ? `<skill><selector>${xml(item.selector)}</selector><name>${xml(item.name)}</name><description>${xml(item.description)}</description>${degraded}${body}</skill>`
      : `<collection><id>${xml(item.id)}</id><name>${xml(item.name)}</name>${item.description ? `<description>${xml(item.description)}</description>` : ""}${degraded}${body}</collection>`;
  return { text, bytes: Buffer.byteLength(text) };
}

export function renderAgentCatalog(
  scope: Extract<AgentBrowseProjection, { status: "available" }>["scope"],
  items: readonly AgentCatalogItem[],
): string {
  const entries = items.map(renderEntry);
  const records = entries.map((entry) => entry.text);
  const scopeAttributes =
    scope.kind === "root" ? 'scope="root"' : `scope="collection" id="${xml(scope.id)}"`;
  const emptyMessage =
    scope.kind === "root"
      ? "No managed Collections are currently exposed."
      : "No Skills or referenced Collections are available in this Collection.";
  const instructions =
    scope.kind === "collection" && scope.instructions
      ? `<instructions>${xml(scope.instructions)}</instructions>`
      : "";
  const catalog = `<managed_skill_catalog ${scopeAttributes}>${instructions}${records.join("") || emptyMessage}</managed_skill_catalog>`;
  const output =
    scope.kind === "collection"
      ? catalog
      : [
          "Collection as Skill: description → custom instructions + member descriptions → selected Skill instructions. Follow applicable instructions.",
          "Before planning or answering, browse relevant Collections and load matching Skills; skip unrelated branches. Use exact displayed addresses.",
          "Reuse content in context, including across References; reread only if missing (e.g. after compaction) or stale.",
          "- Enter: skctl agent browse <collection-id>",
          "- Search: skctl agent search <query> [--in <collection-id>] [--recursive]",
          "- Load one or more: skctl agent load <selector> [selector...]",
          "Bodies already expanded in the catalog are ready to use; do not load them again.",
          "Resources, as needed (paths relative to Skill Root):",
          "- List: skctl agent ls <selector> [directory]",
          "- Read: skctl agent read <address> [root-relative-path]",
          "- Copy: skctl agent download <selector> <root-relative-path> --output <host-path>",
          "- Run: skctl agent run <selector> -- <command> [args...] (temporary Skill copy; use absolute paths for persistent outputs)",
          "See subcommand --help for options.",
          catalog,
        ].join("\n");
  const finalOutput = `${output}\n`;
  if (Buffer.byteLength(finalOutput) > maximumPromptBytes) {
    const hasDisclosure = items.some((item) => item.disclosure?.requested === "body");
    if (!hasDisclosure) throw new TextTooLarge({ message: "Catalog prompt is too large" });
    const largest = entries
      .map((entry, index) => ({ entry, item: items[index]! }))
      .sort((left, right) => right.entry.bytes - left.entry.bytes)
      .slice(0, 3)
      .map(({ entry, item }) => {
        const label = item.kind === "skill" ? item.selector : item.id;
        return `${label} (${entry.bytes} bytes)`;
      });
    throw new TextTooLarge({
      message:
        `Catalog prompt is too large` +
        (largest.length
          ? `; largest entries: ${largest.join(", ")}. Reduce their disclosed content or narrow the catalog scope.`
          : "."),
    });
  }
  return finalOutput;
}
