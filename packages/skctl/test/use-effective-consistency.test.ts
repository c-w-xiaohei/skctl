/**
 * Behavioral tests for use list --effective against the single-capture
 * boundary: the CLI renders exactly the rows listEffectiveUse composed —
 * no second datasource may be consulted, no body bytes may leak, and every
 * dynamic path reaching the terminal is escaped.
 *
 * Scenario realism: the fakes model what one coherent capture produces
 * when a mutation happened just before the read — the newer truth — versus
 * the stale facts a two-read implementation would have joined from its
 * older workspace capture. The forbidden outcome stays what it always was:
 * a row concatenating the newer authorization verdict or description with
 * the older capture's registration or settings provenance. With the real
 * Core such a mixture cannot exist; these tests lock that the CLI never
 * reintroduces the hazard by consulting anything besides the one API.
 */

import { expect, test } from "bun:test";
import { Effect } from "effect";
import { runMain } from "../src/main";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdoutText: () => stdout.join(""),
    stderrText: () => stderr.join(""),
    io: {
      stdout: { write: (value: string) => void stdout.push(String(value)) },
      stderr: { write: (value: string) => stderr.push(String(value)) },
    },
  };
}

/** One tab-separated field value by exact label, same discipline as the PTY suite. */
function fieldOf(line: string | undefined, label: string): string | undefined {
  if (line === undefined) return undefined;
  const prefix = `${label} `;
  for (const field of line.split("\t").slice(1)) {
    if (field.startsWith(prefix)) return field.slice(prefix.length);
  }
  return undefined;
}

function lineFor(stdout: string, address: string): string | undefined {
  return stdout.split("\n").find((line) => line.startsWith(`${address}\t`));
}

function owner(file: string) {
  return { level: "project" as const, file, pointer: "/skills/guide" };
}

interface RowSpec {
  readonly effective: "description" | "body";
  readonly reason?: string;
  readonly description?: string;
  readonly discloseFile: string | null;
  readonly descriptionFile?: string | null;
  readonly declaredFiles: readonly string[];
}

/** One row exactly as the single-capture API composes it. */
function row(spec: RowSpec) {
  return {
    address: ":guide",
    kind: "skill" as const,
    requested: "body" as const,
    effective: spec.effective,
    ...(spec.reason ? { reason: spec.reason } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    declared: spec.declaredFiles.map(owner),
    sources: {
      disclose: spec.discloseFile ? owner(spec.discloseFile) : null,
      description: spec.descriptionFile ? owner(spec.descriptionFile) : null,
    },
  };
}

/**
 * Runs the listing with the single-capture API faked. getWorkspace and
 * browseCatalog are deliberately absent: any access throws a TypeError in
 * the fake surface itself, so a CLI still consulting a second datasource
 * cannot pass for the wrong reason.
 */
async function runEffective(rows: readonly ReturnType<typeof row>[]) {
  const { io, stdoutText, stderrText } = capture();
  const code = await runMain(["use", "list", "--effective"], {
    cwd: "/tmp",
    api: {
      getWorkspace: undefined,
      browseCatalog: undefined,
      listEffectiveUse: (() => Effect.succeed({ value: { rows }, diagnostics: [] })) as never,
    } as never,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  return { code, stdout: stdoutText(), stderr: stderrText() };
}

test("an approved row passes through strictly: verdict, truth registration, no stale facts, no body bytes", async () => {
  // The coherent capture holds the newer truth: the grant covers the entry
  // as NEW.jsonc registers it. The stale world — registration in OLD.jsonc —
  // is what a two-read join would have produced; it must not appear anywhere.
  const result = await runEffective([
    row({
      effective: "body",
      description: "Guide",
      discloseFile: "/tmp/NEW.jsonc",
      declaredFiles: ["/tmp/NEW.jsonc"],
    }),
  ]);
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
  const line = lineFor(result.stdout, ":guide");
  expect(line).toBeDefined();
  expect(fieldOf(line, "requested")).toBe("body");
  expect(fieldOf(line, "effective")).toBe("body");
  expect(fieldOf(line, "registered")).toContain("NEW.jsonc");
  expect(fieldOf(line, "source")).toContain("NEW.jsonc");
  // No fact of a divergent older capture may bleed into the output.
  expect(result.stdout).not.toContain("OLD.jsonc");
  // The listing is never an expansion channel.
  expect(result.stdout).not.toContain("secret body bytes");
});

test("a degraded row passes through strictly: description level, reason, current override text", async () => {
  // Unconfirmed after content truthfully changed: the capture's override
  // text is current, the verdict is description, and the settings provenance
  // names the file that actually wrote it — one snapshot, never a mixture.
  const result = await runEffective([
    row({
      effective: "description",
      reason: "unconfirmed",
      description: "Override added between the two reads",
      discloseFile: "/tmp/OLD.jsonc",
      descriptionFile: "/tmp/OLD.jsonc",
      declaredFiles: ["/tmp/OLD.jsonc"],
    }),
  ]);
  expect(result.code).toBe(0);
  const line = lineFor(result.stdout, ":guide");
  expect(line).toBeDefined();
  expect(fieldOf(line, "requested")).toBe("body");
  expect(fieldOf(line, "effective")).toBe("description");
  expect(fieldOf(line, "reason")).toBe("unconfirmed");
  expect(fieldOf(line, "description")).toBe("Override added between the two reads");
  expect(fieldOf(line, "description-source")).toContain("OLD.jsonc");
  expect(fieldOf(line, "source")).toContain("OLD.jsonc");
});

test("provenance file paths escape hidden and control characters in the effective listing", async () => {
  // The RLO character U+202E inside a file path is terminal-hostile: it can
  // invert what the user believes they are reading. Every path the listing
  // prints — source, description-source, registered — passes through the
  // same escaping as every other terminal surface, with the count line.
  const rlo = String.fromCodePoint(0x202e);
  const hostile = `/tmp/reg${rlo}istered.jsonc`;
  const result = await runEffective([
    row({
      effective: "description",
      reason: "unconfirmed",
      description: "Entry specific description",
      discloseFile: hostile,
      descriptionFile: hostile,
      declaredFiles: [hostile],
    }),
  ]);
  expect(result.code).toBe(0);
  // The raw control character never reaches the terminal anywhere in output.
  expect(result.stdout).not.toContain(rlo);
  // Its escaped form is visible at least once — provenance fields do exist.
  expect(result.stdout.toLowerCase()).toContain("\\u{202e}");
  // The escape count contract line, exact wording.
  expect(result.stdout).toContain("hidden or control characters escaped in the display above");
});
