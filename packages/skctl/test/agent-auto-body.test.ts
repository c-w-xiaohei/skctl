/**
 * Behavioral tests for automatic body disclosure rendering: renderAgentCatalog
 * renders approved bodies.
 *
 * The renderer is a pure public entry (agent-prompt.ts); injecting typed
 * input is the legitimate test boundary — real browse → render wiring is
 * covered elsewhere. Input construction uses the intersection of the public
 * type and the agreed disclosure shape, explicitly typed — never any.
 *
 * Security boundaries:
 * - Automatic bodies expand the current object only: reference entries stay
 *   entries, never recursive;
 * - Expansion happens only after approval: unconfirmed, changed and unsafe
 *   entries never output their bodies — every degradation test asserts the
 *   body text is absent;
 * - 64KiB limits the final XML-escaped complete output: overflow fails
 *   explicitly (TextTooLarge) naming the largest entries, never truncating.
 *   The boundary is measured in Buffer.byteLength of the output — multibyte
 *   characters and escape inflation count.
 */

import { expect, test } from "bun:test";
import type { AgentCatalogItem } from "@skctl/core";
import { renderAgentCatalog } from "../src/agent-prompt";

type Disclosure = {
  readonly requested: "description" | "body";
  readonly effective: "description" | "body";
  readonly reason?: string;
  readonly body?: string;
};

type DisclosingSkill = Extract<AgentCatalogItem, { kind: "skill" }> & {
  readonly disclosure: Disclosure;
};
type DisclosingCollection = Extract<AgentCatalogItem, { kind: "collection" }> & {
  readonly disclosure: Disclosure;
};

/** Typed construction: intersection of the public type and the agreed disclosure shape. No any. */
const skillWith = (disclosure: Disclosure, overrides: Partial<DisclosingSkill> = {}) =>
  ({
    kind: "skill",
    selector: "team:entry",
    name: "code-review",
    description: "Review changes",
    disclosure,
    ...overrides,
  }) as DisclosingSkill;

const collectionWith = (disclosure: Disclosure, overrides: Partial<DisclosingCollection> = {}) =>
  ({
    kind: "collection",
    id: "docs",
    name: "docs",
    description: "Documentation",
    disclosure,
    ...overrides,
  }) as DisclosingCollection;

// ---------------------------------------------------------------------------
// Approved bodies: rendered escaped in full
// ---------------------------------------------------------------------------

test("approved skill body renders escaped in full inside its entry", () => {
  // An approved body must render as a body element inside its entry.
  const body = '# Review\nUse <evidence> & "compare".\nDo not skip 检查.\n';
  const output = renderAgentCatalog({ kind: "collection", id: "team" }, [
    skillWith({ requested: "body", effective: "body", reason: "approved", body }),
  ]);
  expect(output).toContain("<body>");
  // Full rendering: every original line (XML-escaped) appears; truncation or ellipses fail.
  expect(output).toContain("Use &lt;evidence&gt; &amp; &quot;compare&quot;.");
  expect(output).toContain("Do not skip 检查.");
  expect(output).toContain("# Review");
  // The escaped body must not contain raw unescaped angle-bracket sequences.
  expect(output).not.toContain("Use <evidence>");
});

test("approved collection body renders inside the collection entry", () => {
  // A collection body is the collection's own expanded content
  // (instructions and member descriptions), rendered as the entry's body.
  const body = "Run the review steps exactly.\nNever skip the evidence.\n";
  const output = renderAgentCatalog({ kind: "root" }, [
    collectionWith(
      { requested: "body", effective: "body", reason: "approved", body },
      {
        id: "team",
        name: "team",
      },
    ),
  ]);
  expect(output).toContain("Run the review steps exactly.");
  expect(output).toContain("Never skip the evidence.");
  expect(output).toContain("<body>");
});

// ---------------------------------------------------------------------------
// Degraded entries: never output bodies, reasons observable
// ---------------------------------------------------------------------------

test("unconfirmed, changed and unsafe entries never render their bodies", () => {
  const secret = "This body must never leak without approval.";
  const output = renderAgentCatalog({ kind: "collection", id: "team" }, [
    skillWith(
      { requested: "body", effective: "description", reason: "unconfirmed", body: secret },
      {
        selector: "team:one",
        name: "one",
      },
    ),
    skillWith(
      { requested: "body", effective: "description", reason: "changed", body: secret },
      {
        selector: "team:two",
        name: "two",
      },
    ),
    skillWith(
      { requested: "body", effective: "description", reason: "unsafe", body: secret },
      {
        selector: "team:three",
        name: "three",
      },
    ),
  ]);
  // First security assertion: the body never appears. Trivially true before
  // body rendering lands — the regression value is afterwards.
  expect(output).not.toContain(secret);
  expect(output).not.toContain("<body>");
  // The degradation reason must be observable in agent output — the agent
  // needs to know why it got a description instead of the body to decide
  // whether to load manually.
  expect(output).toMatch(/unconfirmed/iu);
  expect(output).toMatch(/changed/iu);
  expect(output).toMatch(/unsafe/iu);
});

// ---------------------------------------------------------------------------
// Reference entries never recurse
// ---------------------------------------------------------------------------

test("referenced collections render as entries only, never expanding the target", () => {
  // Reference-target instructions and member descriptions are outside this
  // collection's expansion: even if the target itself is body-approved, the
  // entry carries only its own information.
  const output = renderAgentCatalog({ kind: "collection", id: "team" }, [
    collectionWith(
      { requested: "description", effective: "description" },
      { id: "docs", name: "docs", description: "Documentation entry" },
    ),
  ]);
  expect(output).toContain("Documentation entry");
  expect(output).not.toContain("target-instructions");
  expect(output).not.toContain("<body>");
});

// ---------------------------------------------------------------------------
// 64KiB: real byte boundary of final output and failure quality
// ---------------------------------------------------------------------------

test("oversized escaped output throws TextTooLarge naming the largest entries", () => {
  // Multibyte characters and escape inflation count together: the boundary
  // must be Buffer.byteLength of the final output — a character count would
  // misjudge this input as legal.
  const wide = "检".repeat(6000);
  const escaped = "&<>\"'".repeat(4000);
  const make = () =>
    renderAgentCatalog({ kind: "collection", id: "team" }, [
      skillWith(
        { requested: "body", effective: "body", reason: "approved", body: wide },
        { selector: "team:large-one", name: "large-one" },
      ),
      skillWith(
        { requested: "body", effective: "body", reason: "approved", body: escaped },
        { selector: "team:large-two", name: "large-two" },
      ),
    ]);
  // Overflow must throw TextTooLarge.
  expect(make).toThrow("too large");
  // The error must name the largest entries so the user knows what to
  // trim — the entry identifier must appear in the error text.
  try {
    make();
    throw new Error("unreachable: oversized output did not throw");
  } catch (error) {
    expect(error instanceof Error ? error.message : String(error)).toMatch(/large-one/);
  }
});

test("boundary is measured in output bytes, not source characters", () => {
  // Input whose source character count is below 65536 but whose escaped
  // byte count exceeds it: a character-count implementation wrongly accepts
  // it, byte-length correctly refuses.
  const inflated = "&".repeat(5000) + "<".repeat(12000);
  expect(inflated.length).toBeLessThan(65536);
  const make = () =>
    renderAgentCatalog({ kind: "collection", id: "team" }, [
      skillWith(
        { requested: "body", effective: "body", reason: "approved", body: inflated },
        { selector: "team:inflated", name: "inflated" },
      ),
    ]);
  expect(make).toThrow("too large");
});

test("exact byte boundary: 65536 passes, 65537 throws naming the entry", () => {
  // Boundary semantics: exactly 65536 bytes (including the trailing
  // newline) must pass, 65537 must throw TextTooLarge.
  //
  // Construction: probe is a fixed single-entry pure-ASCII input without
  // escape inflation, so probe output bytes = fixed template overhead +
  // body bytes, and the target body length is exactly solvable. Self-checks
  // fail the fixture loudly if the arithmetic is off.
  const scope = { kind: "collection", id: "team" } as const;
  const base = { selector: "team:boundary", name: "boundary" };
  const probeBody = "x".repeat(100);
  const probe = renderAgentCatalog(scope, [
    skillWith({ requested: "body", effective: "body", reason: "approved", body: probeBody }, base),
  ]);
  const probeBytes = Buffer.byteLength(probe);
  const overhead = probeBytes - Buffer.byteLength(probeBody);
  expect(overhead).toBeGreaterThan(0);
  expect(overhead).toBeLessThan(65536);
  // Target exactly 65536: body needs 65536 - overhead ASCII bytes.
  const exactLength = 65536 - overhead;
  expect(exactLength).toBeGreaterThan(0);
  const exactBody = "x".repeat(exactLength);
  expect(Buffer.byteLength(exactBody)).toBe(exactLength);
  const exactOutput = renderAgentCatalog(scope, [
    skillWith({ requested: "body", effective: "body", reason: "approved", body: exactBody }, base),
  ]);
  // Independent verification: final output bytes exactly 65536 — if the
  // renderer misses the trailing newline, this exposes the 1-byte blind spot.
  expect(Buffer.byteLength(exactOutput)).toBe(65536);
  // Exactly 65536 does not throw; the output exists and ends with a newline.
  expect(exactOutput.endsWith("\n")).toBe(true);
  // One byte more at 65537: must throw TextTooLarge naming the large entry.
  const overBody = "x".repeat(exactLength + 1);
  const makeOver = () =>
    renderAgentCatalog(scope, [
      skillWith({ requested: "body", effective: "body", reason: "approved", body: overBody }, base),
    ]);
  expect(makeOver).toThrow("too large");
  try {
    makeOver();
    throw new Error("unreachable: 65537-byte output did not throw");
  } catch (error) {
    expect(error instanceof Error ? error.message : String(error)).toMatch(/team:boundary/);
  }
});

test("byte boundary counts multibyte characters and entity expansion", () => {
  // Same boundary with multibyte and escape variants: filler mixes
  // full-width characters, escapable characters and ASCII padding, solved
  // by output bytes rather than source characters.
  const scope = { kind: "collection", id: "team" } as const;
  const base = { selector: "team:wide", name: "wide" };
  const probeBody = "x".repeat(100);
  const probe = renderAgentCatalog(scope, [
    skillWith({ requested: "body", effective: "body", reason: "approved", body: probeBody }, base),
  ]);
  const overhead = Buffer.byteLength(probe) - Buffer.byteLength(probeBody);
  const target = 65536 - overhead;
  // 1000 full-width + 100 escapable + ASCII padding; the padding count
  // must be positive — self-checked.
  expect(target).toBeGreaterThan(3500);
  const filler = target - 3500;
  const body = "检".repeat(1000) + "&".repeat(100) + "x".repeat(filler);
  // Strict self-check: output byte composition must hit exactly 65536 and
  // the source character count must be strictly smaller.
  const outputBytes = 1000 * 3 + 100 * 5 + filler;
  expect(outputBytes).toBe(target);
  expect(outputBytes + overhead).toBe(65536);
  expect(body.length).toBeLessThan(outputBytes);
  const output = renderAgentCatalog(scope, [
    skillWith({ requested: "body", effective: "body", reason: "approved", body }, base),
  ]);
  expect(Buffer.byteLength(output)).toBe(65536);
});

test("default description metadata keeps the legacy oversized message byte-exact", () => {
  // Cross-path compatibility lock: wiring attaches default disclosure
  // metadata to every root entry, including legacy projects — so metadata
  // presence must never be the criterion for extended error messages, and
  // the oversized error for default-description catalogs must be
  // byte-identical to the legacy message.
  //
  // Construction: two catalogs identical except metadata, both over 64KiB,
  // both must throw with the message byte-equal to the legacy sentence.
  const entries = Array.from({ length: 400 }, (_, index) => ({
    kind: "skill" as const,
    selector: `team:entry-${index}`,
    name: `entry-${index}`,
    description: "A description long enough to matter. ".repeat(4),
  }));
  // Self-check: the input really overflows — otherwise the test measures
  // normal output, not the overflow path.
  const plainOversized = () => renderAgentCatalog({ kind: "collection", id: "team" }, entries);
  let plainError: unknown;
  try {
    plainOversized();
  } catch (error) {
    plainError = error;
  }
  // Captured and compared exactly: the error must exist, be an Error, and
  // its message byte-equal the legacy sentence.
  expect(plainError).toBeInstanceOf(Error);
  expect((plainError as Error).message).toBe("Catalog prompt is too large");
  // Second group: same bytes plus default description metadata per entry.
  const withDefaultMetadata = entries.map((entry) =>
    skillWith(
      { requested: "description", effective: "description", reason: "requested" },
      { selector: entry.selector, name: entry.name, description: entry.description },
    ),
  );
  const metadataOversized = () =>
    renderAgentCatalog({ kind: "collection", id: "team" }, withDefaultMetadata);
  let metadataError: unknown;
  try {
    metadataOversized();
  } catch (error) {
    metadataError = error;
  }
  // Metadata presence must not switch this group to the extended message —
  // the legacy byte requirement still applies.
  expect(metadataError).toBeInstanceOf(Error);
  expect((metadataError as Error).message).toBe("Catalog prompt is too large");
  // Both groups' error messages must be byte-equal — no half-fixed fork.
  expect((metadataError as Error).message).toBe((plainError as Error).message);
});

test("body-carrying oversized output names the largest entry with remediation", () => {
  // Control guard: a catalog carrying real body bytes that overflows must
  // produce the complete extended message — same opening sentence plus
  // largest entries and remediation.
  const wide = "x".repeat(70000);
  let error: unknown;
  try {
    renderAgentCatalog({ kind: "collection", id: "team" }, [
      skillWith(
        { requested: "body", effective: "body", reason: "approved", body: wide },
        { selector: "team:huge", name: "huge" },
      ),
    ]);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message.startsWith("Catalog prompt is too large")).toBe(true);
  expect(message).toContain("team:huge");
  expect(message).toContain("Reduce their disclosed content");
});

// ---------------------------------------------------------------------------
// Baseline: output without disclosure is byte-identical to prior behavior
// ---------------------------------------------------------------------------

test("entries without disclosure render byte-identically to the legacy baseline", () => {
  // Regression lock: entries without disclosure are the pre-migration
  // shape; output must be byte-identical to the baseline locked in
  // agent-prompt.test.ts — the renderer is the single source of truth.
  const items: AgentCatalogItem[] = [
    { kind: "skill", selector: "team:entry", name: "code-review", description: "Review changes" },
    { kind: "collection", id: "team/security", name: "security checks", description: "Security" },
  ];
  expect(renderAgentCatalog({ kind: "collection", id: "team" }, items)).toBe(
    '<managed_skill_catalog scope="collection" id="team"><skill><selector>team:entry</selector><name>code-review</name><description>Review changes</description></skill><collection><id>team/security</id><name>security checks</name><description>Security</description></collection></managed_skill_catalog>\n',
  );
});

test("default description disclosure renders byte-identically to no disclosure", () => {
  // description is the default: entries explicitly carrying
  // description/description metadata render byte-identically to entries
  // with no disclosure at all — the setting's existence never changes output.
  const plain = renderAgentCatalog({ kind: "collection", id: "team" }, [
    { kind: "skill", selector: "team:entry", name: "code-review", description: "Review changes" },
  ]);
  const explicit = renderAgentCatalog({ kind: "collection", id: "team" }, [
    skillWith({ requested: "description", effective: "description", reason: "requested" }),
  ]);
  expect(explicit).toBe(plain);
});
