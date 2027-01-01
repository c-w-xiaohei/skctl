import { expect, test } from "bun:test";
import { renderAgentCatalog } from "../src/agent-prompt";

test("root catalog carries discovery and resource instructions for direct system injection", () => {
  const output = renderAgentCatalog({ kind: "root" }, [
    { kind: "collection", id: "team", name: "team", description: "Engineering workflows" },
  ]);
  expect(output).toContain(
    "Collection as Skill: description → custom instructions + member descriptions → selected Skill instructions.",
  );
  for (const command of [
    "browse <collection-id>",
    "load <selector>",
    "read <address>",
    "download <selector>",
    "run <selector>",
  ])
    expect(output).toContain(`skctl agent ${command}`);
  expect(output).toContain("Load one or more: skctl agent load <selector> [selector...]");
  expect(output).toContain(
    '<managed_skill_catalog scope="root"><collection><id>team</id><name>team</name><description>Engineering workflows</description></collection></managed_skill_catalog>',
  );
});

test("root preamble: the ruled line order and wording exactly — Search and reuse after Enter, unified read in place; every other byte is the cross-version invariant", () => {
  // Cross-version lock, item 5 of the plan scope (user-authorized change,
  // final wording and order by ruling): the root preamble is compared byte
  // for byte against its agreed composition. Exactly the specified
  // explanation lines may differ from the pre-disclosure version: the
  // Search line and the reuse line inserted as a pair after the Enter line,
  // and the Read line replaced in place with the unified-reading form.
  // Everything else — the three opening sentences, the Enter/Load/Resources/
  // List/Copy/Run/help command lines byte for byte in their original order,
  // and the managed_skill_catalog segment — is a byte-level invariant: any
  // rewording, reordering or whitespace drift outside the specified lines
  // fails this test.
  const items = [
    { kind: "collection", id: "team", name: "team", description: "Engineering workflows" },
  ] as const;
  const catalog =
    '<managed_skill_catalog scope="root"><collection><id>team</id><name>team</name><description>Engineering workflows</description></collection></managed_skill_catalog>';
  const output = renderAgentCatalog({ kind: "root" }, [...items]);
  const expected = `${[
    // Invariant opening sentences: pre-disclosure bytes exactly.
    "Collection as Skill: description → custom instructions + member descriptions → selected Skill instructions. Follow applicable instructions.",
    "Before planning or answering, browse relevant Collections and load matching Skills; skip unrelated branches. Use exact displayed addresses.",
    "Reuse content in context, including across References; reread only if missing (e.g. after compaction) or stale.",
    // Invariant command lines: byte for byte the pre-disclosure wording.
    "- Enter: skctl agent browse <collection-id>",
    // Specified inserted lines in the ruled order: unified search
    // immediately after Enter, then the Load line in its original place,
    // then reuse of bodies already expanded into the catalog.
    "- Search: skctl agent search <query> [--in <collection-id>] [--recursive]",
    "- Load one or more: skctl agent load <selector> [selector...]",
    "Bodies already expanded in the catalog are ready to use; do not load them again.",
    "Resources, as needed (paths relative to Skill Root):",
    "- List: skctl agent ls <selector> [directory]",
    // Unified read replacing the legacy resource-only Read line in place.
    "- Read: skctl agent read <address> [root-relative-path]",
    "- Copy: skctl agent download <selector> <root-relative-path> --output <host-path>",
    "- Run: skctl agent run <selector> -- <command> [args...] (temporary Skill copy; use absolute paths for persistent outputs)",
    "See subcommand --help for options.",
    // Invariant catalog segment: byte for byte, including the final newline.
    catalog,
  ].join("\n")}\n`;
  expect(output).toBe(expected);
  // The catalog segment itself never participates in the explanation-line
  // changes: it appears verbatim, exactly once.
  expect(output.split(catalog).length).toBe(2);
});

test("collection catalog preserves typed hierarchy without repeating root instructions", () => {
  expect(
    renderAgentCatalog({ kind: "collection", id: "team" }, [
      { kind: "skill", selector: "team:entry", name: "code-review", description: "Review changes" },
      { kind: "collection", id: "team/security", name: "security checks", description: "Security" },
    ]),
  ).toBe(
    '<managed_skill_catalog scope="collection" id="team"><skill><selector>team:entry</selector><name>code-review</name><description>Review changes</description></skill><collection><id>team/security</id><name>security checks</name><description>Security</description></collection></managed_skill_catalog>\n',
  );
});

test("metadata cannot close XML nodes or alter scope attributes", () => {
  const output = renderAgentCatalog({ kind: "collection", id: 'team"&' }, [
    {
      kind: "skill",
      selector: "team:entry",
      name: "code-review",
      description: 'Use <review> & "compare" </description></skill>',
    },
  ]);
  expect(output).toBe(
    '<managed_skill_catalog scope="collection" id="team&quot;&amp;"><skill><selector>team:entry</selector><name>code-review</name><description>Use &lt;review&gt; &amp; &quot;compare&quot; &lt;/description&gt;&lt;/skill&gt;</description></skill></managed_skill_catalog>\n',
  );
});

test("empty root retains onboarding and an explicit empty catalog", () => {
  const output = renderAgentCatalog({ kind: "root" }, []);
  expect(output).toContain("skctl agent browse <collection-id>");
  expect(output).toContain(
    '<managed_skill_catalog scope="root">No managed Collections are currently exposed.</managed_skill_catalog>',
  );
});

test("an empty collection reports its own available contents without root onboarding", () => {
  expect(renderAgentCatalog({ kind: "collection", id: "team" }, [])).toBe(
    '<managed_skill_catalog scope="collection" id="team">No Skills or referenced Collections are available in this Collection.</managed_skill_catalog>\n',
  );
});

test("oversized catalog fails rather than silently omitting candidates", () => {
  expect(() =>
    renderAgentCatalog({ kind: "root" }, [
      { kind: "collection", id: "team", name: "team", description: "x".repeat(65536) },
    ]),
  ).toThrow("Catalog prompt is too large");
  expect(() =>
    renderAgentCatalog({ kind: "collection", id: "team", instructions: "x".repeat(65536) }, []),
  ).toThrow("Catalog prompt is too large");
});

test("collection instructions preserve multiline text and cannot close XML nodes", () => {
  expect(
    renderAgentCatalog(
      {
        kind: "collection",
        id: "team",
        instructions: '# Workflow\nUse <evidence> & "compare".\n</instructions>',
      },
      [],
    ),
  ).toBe(
    '<managed_skill_catalog scope="collection" id="team"><instructions># Workflow\nUse &lt;evidence&gt; &amp; &quot;compare&quot;.\n&lt;/instructions&gt;</instructions>No Skills or referenced Collections are available in this Collection.</managed_skill_catalog>\n',
  );
  expect(renderAgentCatalog({ kind: "collection", id: "team", instructions: "" }, [])).toBe(
    renderAgentCatalog({ kind: "collection", id: "team" }, []),
  );
});
