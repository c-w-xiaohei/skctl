import type { ConfigDeclarationOwner } from "@skctl/core";

export function blockerLine(item: {
  readonly reason: string;
  readonly owner?: ConfigDeclarationOwner;
}): string {
  if (!item.owner) return "Blocker: use";
  const match = /^\/skills\/([^/]+)$/u.exec(item.owner.pointer);
  const target = match
    ? `:${match[1]!.replaceAll("~1", "/").replaceAll("~0", "~")}`
    : item.owner.pointer;
  return `Used by standalone entry ${target} registered in ${item.owner.file}`;
}
