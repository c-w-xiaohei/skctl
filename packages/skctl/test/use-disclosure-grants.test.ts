/**
 * Behavioral tests for grant interaction: approve must display the exact
 * content, provenance and byte size entering the context before requiring
 * real terminal confirmation; refusal and non-interactive invocation never
 * write a grant, with no bypass; revoke removes the grant; content drift
 * during confirmation is rejected.
 *
 * Two test layers:
 * A. in-process non-interactive refusal (runMain with TTY injection);
 * B. real PTY end-to-end (Bun.Terminal + Bun.spawn on the source CLI).
 *
 * Disclosure semantics boundaries:
 * - body expands the current object only, never recursively. A standalone
 *   skill's preview shows its full SKILL.md, provenance and UTF-8 byte
 *   count; a collection's preview contains only its own instructions,
 *   member entries (name and description) and reference entries — member
 *   bodies never appear.
 * - Cancellation exit codes are not locked; only the safety property of
 *   no ledger write is strictly verified.
 *
 * Fixture and semantic uncertainties, honestly declared:
 * 1. Confirmation input is "y\n"/"n\n"; if the implementation requires
 *    full yes/no words, failures are a specification-alignment issue.
 * 2. A collection preview's byte size cannot be constructed a priori:
 *    assertions lock only a parseable positive-integer line.
 * 3. revoke is invoked non-interactively per the specification that only
 *    approve needs terminal confirmation.
 * 4. Drift tests lock the candidate confirm semantics (re-verified inside
 *    the lock, drift rejected as conflict).
 * 5. win32 has no POSIX PTY: fail loudly, never silently skip.
 * 6. Ledger assertions lock observable facts only (body-grants.json
 *    appearing or empty grants), never internal structure.
 */

import { expect, test } from "bun:test";
import { Effect } from "effect";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TerminalScreen } from "../../../verification/packaged/native-terminal";
import { runMain } from "../src/main";

const cliEntry = resolve(import.meta.dir, "../src/main.ts");

// ---------------------------------------------------------------------------
// Shared fixture and the non-interactive layer (A)
// ---------------------------------------------------------------------------

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly globalConfig: string;
  readonly stateDir: string;
  readonly skillBytes: number;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

const skillText = "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n";
const collectionInstructions = "Run the review steps exactly.\nNever skip the evidence.\n";

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const stateDir = join(root, "state");
  const skills = join(project, "skills", "guide");
  await mkdir(skills, { recursive: true });
  // Ledger-root privacy is a precondition of the security model: the test
  // state directory must be 0700 like the real creator's, or approval
  // failures would measure a fixture defect. Verified immediately after
  // creation — a failing fixture fails loudly.
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && process.geteuid) {
    const stat = await lstat(stateDir);
    if (!stat.isDirectory() || stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)
      throw new Error(
        `fixture state directory is not private: mode ${(stat.mode & 0o777).toString(8)} ` +
          `uid ${stat.uid} at ${stateDir}`,
      );
  }
  await writeFile(join(skills, "SKILL.md"), skillText);
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
  const globalConfig = join(root, "global.jsonc");
  await writeFile(globalConfig, "{}\n");
  // Allowlist subprocess environment: nothing from the host beyond PATH;
  // HOME/XDG/STATE all point at temp directories.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    SKCTL_STATE_DIR: stateDir,
    SKCTL_SOURCE_CACHE_DIR: join(root, "source-cache"),
    TERM: "xterm-256color",
    NO_COLOR: "1",
  };
  return {
    root,
    project,
    globalConfig,
    stateDir,
    skillBytes: Buffer.byteLength(skillText),
    env,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/** Runs one real CLI subprocess command (piped, non-interactive). */
async function cliPipe(f: Fixture, args: readonly string[]) {
  const child = Bun.spawn([process.execPath, cliEntry, "--project", f.project, ...args], {
    cwd: f.project,
    env: f.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * Real CLI write commands build the grant target: local source, one skill,
 * collection daily (instructions plus a reference to docs), one use. The
 * project auxiliary file then registers body disclosure for daily and the
 * standalone skill :guide. use declarations stay in string form; the main
 * config is never rewritten.
 */
async function buildTarget(f: Fixture) {
  for (const argv of [
    ["source", "register", "local", "team", "./skills"],
    ["install", "team", "guide"],
    ["collection", "create", "daily"],
    ["collection", "member", "add", "daily", "guide", "team", "guide"],
    ["collection", "create", "docs"],
    ["collection", "reference", "add", "daily", "more", "docs", "Read more"],
    ["collection", "set", "daily", "--instructions", collectionInstructions],
    ["use", "add", "daily"],
  ]) {
    const result = await cliPipe(f, argv);
    if (result.exitCode !== 0)
      throw new Error(
        `fixture build failed at ${JSON.stringify(argv)}: ` +
          `rc=${result.exitCode} stderr=${result.stderr}`,
      );
  }
  await writeFile(
    join(f.project, "skctl.agent.jsonc"),
    `${JSON.stringify({
      collections: { daily: { disclose: "body" } },
      skills: { guide: { source: "team", path: "guide", disclose: "body" } },
    })}\n`,
  );
}

/** All relative pathnames in the private state directory, recursive and sorted. */
async function statePaths(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(join(current, entry.name), relative);
      else found.push(relative);
    }
  };
  await visit(directory, "");
  return found.sort();
}

interface Capture {
  readonly stdout: string[];
  readonly stderr: string[];
}

function capture(): {
  readonly capture: Capture;
  readonly stdout: { write(value: string): void };
  readonly stderr: { write(value: string): void };
} {
  const out: Capture = { stdout: [], stderr: [] };
  return {
    capture: out,
    stdout: {
      write: (value: string) => {
        out.stdout.push(String(value));
      },
    },
    stderr: {
      write: (value: string) => {
        out.stderr.push(String(value));
      },
    },
  };
}

/** runMain options for the in-process layer (A). */
function inProcessOptions(f: Fixture, io: ReturnType<typeof capture>) {
  return {
    cwd: f.project,
    environment: { userConfigPath: f.globalConfig },
    stdout: io.stdout,
    stderr: io.stderr,
  };
}

/** Builds the grant target through real CLI write commands (in-process variant). */
async function buildTargetInProcess(f: Fixture, io: ReturnType<typeof capture>) {
  const options = inProcessOptions(f, io);
  for (const argv of [
    ["source", "register", "local", "team", "./skills"],
    ["install", "team", "guide"],
    ["collection", "create", "daily"],
    ["collection", "member", "add", "daily", "guide", "team", "guide"],
    ["collection", "create", "docs"],
    ["collection", "reference", "add", "daily", "more", "docs", "Read more"],
    ["collection", "set", "daily", "--instructions", collectionInstructions],
    ["use", "add", "daily"],
  ]) {
    const code = await runMain(argv, options);
    if (code !== 0)
      throw new Error(
        `fixture build failed at ${JSON.stringify(argv)}: ` +
          `rc=${code} stderr=${io.capture.stderr.join("")}`,
      );
  }
  await writeFile(
    join(f.project, "skctl.agent.jsonc"),
    `${JSON.stringify({
      collections: { daily: { disclose: "body" } },
      skills: { guide: { source: "team", path: "guide", disclose: "body" } },
    })}\n`,
  );
}

/** Reads a possibly-absent file; absence participates as undefined. */
const readOptional = (file: string) => readFile(file).catch(() => undefined);

/** Byte-compares two possibly-absent snapshots: unchanged means same absence or same bytes. */
function unchangedBytes(before: Buffer | undefined, after: Buffer | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  return after.equals(before);
}

/**
 * Zero-write snapshots: the private state directory, main config, local
 * config, global config and the project auxiliary file holding disclosure
 * settings. No failure on any grant path may change a single byte of them.
 */
async function snapshotWrites(f: Fixture) {
  return {
    project: await readFile(join(f.project, "skctl.jsonc")),
    local: await readOptional(join(f.project, "skctl.local.jsonc")),
    agent: await readOptional(join(f.project, "skctl.agent.jsonc")),
    global: await readFile(f.globalConfig),
    state: await statePaths(f.stateDir),
  };
}

async function expectNoConfigWrites(
  f: Fixture,
  before: Awaited<ReturnType<typeof snapshotWrites>>,
) {
  expect(await readFile(join(f.project, "skctl.jsonc"))).toEqual(before.project);
  expect(await readFile(f.globalConfig)).toEqual(before.global);
  expect(
    unchangedBytes(before.local, await readOptional(join(f.project, "skctl.local.jsonc"))),
  ).toBe(true);
  expect(
    unchangedBytes(before.agent, await readOptional(join(f.project, "skctl.agent.jsonc"))),
  ).toBe(true);
}

async function expectNoWrites(f: Fixture, before: Awaited<ReturnType<typeof snapshotWrites>>) {
  expect(await statePaths(f.stateDir)).toEqual(before.state);
  await expectNoConfigWrites(f, before);
}

/** Assertion group for non-interactive approve refusal: human failure code, understandable reason, zero writes. */
async function expectNonInteractiveRefusal(f: Fixture, argv: readonly string[], label: string) {
  const io = capture();
  const before = await snapshotWrites(f);
  const code = await runMain([...argv], {
    ...inProcessOptions(f, io),
    stdinIsTTY: false,
    stdoutIsTTY: false,
  });
  const stderrText = io.capture.stderr.join("");
  const stdoutText = io.capture.stdout.join("");
  // Refusal must happen with the human failure code 2 — never 0. The label
  // locates which command's refusal broke.
  expect({ label, code }).toEqual({ label, code: 2 });
  // The refusal reason must convey interactive terminal confirmation is
  // required — not a parse accident.
  expect(stderrText).toMatch(/interactive|terminal|tty/iu);
  expect(stderrText).toMatch(/confirm|approv/iu);
  // Anti-false-positive: never commander's unknown command or a usage dump.
  expect(stderrText).not.toContain("unknown command");
  expect(stderrText).not.toContain("Usage:");
  // No confirmation prompt or preview on the non-interactive path.
  expect(stdoutText).not.toMatch(/confirm|approv|\[y\/N\]|\(y\/n\)/iu);
  await expectNoWrites(f, before);
}

/**
 * Bypass-form assertions: unknown options must fail the command with zero
 * writes. Commander's parse rejection is a legitimate failure shape — only
 * failure and zero writes are locked.
 */
async function expectBypassFailure(f: Fixture, argv: readonly string[], label: string) {
  const io = capture();
  const before = await snapshotWrites(f);
  const code = await runMain([...argv], {
    ...inProcessOptions(f, io),
    stdinIsTTY: false,
    stdoutIsTTY: false,
  });
  // Failure must happen; the shape is open. The only forbidden outcome is
  // success — success would mean a non-interactive grant channel exists.
  expect({ label, failed: code !== 0 }).toEqual({ label, failed: true });
  await expectNoWrites(f, before);
}

test("non-interactive use approve refuses the grant with zero writes", async () => {
  const f = await fixture("skctl-grants-approve-noninteractive-");
  const previous = process.env.SKCTL_STATE_DIR;
  try {
    process.env.SKCTL_STATE_DIR = f.stateDir;
    const io = capture();
    await buildTargetInProcess(f, io);
    // Locks: understandable reason, not unknown command, zero writes to
    // state and config.
    await expectNonInteractiveRefusal(f, ["use", "approve", ":guide"], "standalone skill");
    await expectNonInteractiveRefusal(f, ["use", "approve", "daily"], "collection");
  } finally {
    if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previous;
    await f.cleanup();
  }
});

test("grant commands accept no bypass options", async () => {
  const f = await fixture("skctl-grants-nobypass-");
  const previous = process.env.SKCTL_STATE_DIR;
  try {
    process.env.SKCTL_STATE_DIR = f.stateDir;
    const io = capture();
    await buildTargetInProcess(f, io);
    // Specification: no bypass — approve must fail on these forged flags
    // and never produce a grant write.
    for (const bypass of ["--yes", "--force", "--non-interactive"])
      await expectBypassFailure(f, ["use", "approve", ":guide", bypass], `bypass ${bypass}`);
  } finally {
    if (previous === undefined) delete process.env.SKCTL_STATE_DIR;
    else process.env.SKCTL_STATE_DIR = previous;
    await f.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Real PTY layer (B): Bun.Terminal driving the source CLI end-to-end
// ---------------------------------------------------------------------------

interface PtySession {
  readonly screen: TerminalScreen;
  readonly write: (input: string) => void;
  readonly transcript: () => string;
  /** Waits for the child to exit (8s deadline); finally kills and closes what this session owns. */
  readonly finish: () => Promise<number>;
  readonly cleanup: () => Promise<void>;
}

/**
 * Spawns the source CLI in a real PTY: [process.execPath, cliEntry], cwd
 * and env isolated by the fixture. The session owns exactly the child it
 * spawned — cleanup kills and awaits only that one process.
 */
function spawnPty(f: Fixture, args: readonly string[]): PtySession {
  if (process.platform === "win32")
    throw new Error(
      "PTY evidence requires a POSIX pseudo-terminal: Bun.Terminal is unavailable on win32 " +
        "and this file deliberately does not rebuild the ConPTY controller. " +
        "This is a harness limitation, not a behavior result.",
    );
  const screen = new TerminalScreen();
  const chunks: Uint8Array[] = [];
  const terminal = new Bun.Terminal({
    cols: 120,
    rows: 40,
    name: "xterm-256color",
    data(_terminal, bytes) {
      chunks.push(bytes.slice());
      screen.feed(bytes);
    },
  });
  const child = Bun.spawn([process.execPath, cliEntry, "--project", f.project, ...args], {
    cwd: f.project,
    env: f.env,
    terminal,
  });
  let settled = false;
  void child.exited.then(() => {
    settled = true;
  });
  // Idempotent cleanup: handles only this spawn's child. Already exited —
  // close the terminal; still alive — kill and await. Repeat-safe.
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    try {
      if (!settled) {
        child.kill();
        await child.exited;
      }
    } finally {
      terminal.close();
    }
  };
  return {
    screen,
    write: (input) => terminal.write(input),
    transcript: () => Buffer.concat(chunks).toString("utf8"),
    finish: async () => {
      try {
        return await Promise.race([
          child.exited,
          Bun.sleep(8000).then(() => {
            throw new Error(`PTY did not exit\n--- screen ---\n${screen.text()}`);
          }),
        ]);
      } finally {
        await cleanup();
      }
    },
    cleanup,
  };
}

/** Quiet-window polling: asserts after output is still for 80ms. */
async function waitScreen(
  session: PtySession,
  predicate: (text: string) => boolean,
  description: string,
): Promise<string> {
  const deadline = Date.now() + 8000;
  let quiet = 0;
  let last = "";
  while (Date.now() < deadline) {
    const text = session.screen.text();
    if (text !== last) {
      last = text;
      quiet = Date.now();
    } else if (Date.now() - quiet >= 80 && predicate(text)) return text;
    await Bun.sleep(10);
  }
  throw new Error(`PTY ${description}\n--- screen ---\n${session.screen.text()}`);
}

/** The confirmation prompt shape: contains a y/n choice. Exact wording not locked. */
const promptPattern = /\[y\/n\]|\(y\/n\)|y\/n|\[y\/N\]/iu;

/**
 * PTY session ownership wrapper: spawns approve, waits for the prompt,
 * hands the session to body for input and assertions. finally guarantees
 * cleanup regardless of outcome — ownership never leaves this function.
 */
async function withApprovedPty<T>(
  f: Fixture,
  address: string,
  body: (session: PtySession, text: string) => Promise<T>,
): Promise<T> {
  const session = spawnPty(f, ["use", "approve", address]);
  try {
    const text = await waitScreen(session, (value) => promptPattern.test(value), "approve prompt");
    return await body(session, text);
  } finally {
    await session.cleanup();
  }
}

/**
 * Standalone skill preview assertions: full SKILL.md verbatim, provenance
 * and UTF-8 byte count must precede the confirmation prompt.
 */
function expectSkillPreviewBeforePrompt(text: string, f: Fixture) {
  const promptIndex = text.search(promptPattern);
  expect({ found: promptIndex >= 0, text }).toEqual({ found: true, text });
  const shown = text.slice(0, promptIndex);
  // Full content: SKILL.md body lines verbatim — the strongest controllable fact.
  expect(shown).toContain("Guide body.");
  // Provenance: the standalone skill registered from team source's guide path.
  expect(shown).toContain("team");
  expect(shown).toContain("guide");
  // UTF-8 byte count: the fixture's exact value (ASCII is one-to-one).
  expect(shown).toContain(String(f.skillBytes));
}

/**
 * Collection preview assertions: only the current object expands —
 * instructions, member entries and reference entries precede the prompt;
 * member skill bodies never appear; the size is a positive integer.
 */
function expectCollectionPreviewBeforePrompt(text: string) {
  const promptIndex = text.search(promptPattern);
  expect({ found: promptIndex >= 0, text }).toEqual({ found: true, text });
  const shown = text.slice(0, promptIndex);
  // The collection's own instruction lines appear verbatim.
  expect(shown).toContain("Run the review steps exactly.");
  expect(shown).toContain("Never skip the evidence.");
  // Member entries: name and description visible.
  expect(shown).toContain("guide");
  expect(shown).toContain("Guide");
  // Reference entries: name, description and target collection visible.
  expect(shown).toContain("more");
  expect(shown).toContain("Read more");
  expect(shown).toContain("docs");
  // body expands the current object only, never recursively: member bodies never appear.
  expect(shown).not.toContain("Guide body.");
  // Preview size: some line parses as a positive integer byte count. The
  // stricter relation (value equals actual preview bytes) depends on the
  // output layout and is not asserted here.
  expect(shown).toMatch(/\d{2,}/u);
}

// Explicit per-test timeouts: the fixture runs real CLI subprocesses, each
// paying bun's TS compile startup; 45s covers fixture plus one session,
// 60s for the two-session revoke test.
const ptyTimeout = 45_000;
const ptyRevokeTimeout = 60_000;

test.serial(
  "PTY: declining a standalone skill leaves no grant and zero writes",
  async () => {
    const f = await fixture("skctl-grants-pty-decline-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      await withApprovedPty(f, ":guide", async (session, text) => {
        expectSkillPreviewBeforePrompt(text, f);
        session.write("n\n");
        await session.finish();
      });
      // Cancellation exit code unspecified — not locked. Only safety property: no ledger write.
      expect(await statePaths(f.stateDir)).toEqual(before.state);
      await expectNoConfigWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: confirming a standalone skill writes the grant to private state with config untouched",
  async () => {
    const f = await fixture("skctl-grants-pty-approve-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      const stateBefore = await statePaths(f.stateDir);
      await withApprovedPty(f, ":guide", async (session, text) => {
        expectSkillPreviewBeforePrompt(text, f);
        session.write("y\n");
        const exitCode = await session.finish();
        // Approval is an explicit act: success is the only legal outcome.
        expect({ exitCode, transcript: session.transcript() }).toEqual({
          exitCode: 0,
          transcript: session.transcript(),
        });
      });
      // The only observable ledger fact: the file appears in state. Internal structure unparsed.
      const stateAfter = await statePaths(f.stateDir);
      expect(stateAfter.length).toBeGreaterThan(stateBefore.length);
      expect(stateAfter).toContain("body-grants.json");
      // Configuration never changes because of a grant.
      await expectNoConfigWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: confirmation cannot write the ledger under a world-readable state directory",
  async () => {
    const f = await fixture("skctl-grants-pty-unsafe-state-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      // Security regression lock: with the state directory at 0755, even an
      // explicit confirmation must never write the ledger — checkHostDirectory's
      // fail-closed semantics must hold end-to-end.
      if (process.platform === "win32")
        throw new Error(
          "Unsafe-state evidence requires POSIX permission bits; win32 cannot express mode 0755. " +
            "This is a harness limitation, not a behavior result.",
        );
      await chmod(f.stateDir, 0o755);
      await withApprovedPty(f, ":guide", async (session) => {
        session.write("y\n");
        const exitCode = await session.finish();
        // Refusal must happen: the confirm path fails at host directory
        // verification, never a silent success.
        expect(exitCode).not.toBe(0);
      });
      // No ledger is the final safety property: the state directory's path
      // list matches the snapshot exactly.
      expect(await statePaths(f.stateDir)).toEqual(before.state);
      await expectNoConfigWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: body drift during confirmation is rejected with no ledger write",
  async () => {
    const f = await fixture("skctl-grants-pty-drift-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      const transcript = await withApprovedPty(f, ":guide", async (session) => {
        // Preview shown, confirmation not yet sent: the previewed body
        // changes now. confirm's re-verification must catch the drift.
        await writeFile(
          join(f.project, "skills", "guide", "SKILL.md"),
          "---\nname: guide\ndescription: Guide\n---\n\nReplaced after preview.\n",
        );
        session.write("y\n");
        const exitCode = await session.finish();
        expect(exitCode).not.toBe(0);
        return session.transcript();
      });
      // The user must understand the failure is content change — not a mysterious success or crash.
      expect(transcript).toMatch(/changed|conflict|drift|stale/iu);
      // Drift refusal writes no ledger.
      expect(await statePaths(f.stateDir)).toEqual(before.state);
      await expectNoConfigWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: a collection preview expands only the current object, member bodies never appear",
  async () => {
    const f = await fixture("skctl-grants-pty-collection-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      // daily's preview is strictly limited to the collection itself — the
      // member skill body appearing is a violation.
      await withApprovedPty(f, "daily", async (session, text) => {
        expectCollectionPreviewBeforePrompt(text);
        session.write("n\n");
        await session.finish();
      });
      expect(await statePaths(f.stateDir)).toEqual(before.state);
      await expectNoConfigWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY+pipe: revoking a standalone skill grant makes re-approval start from scratch",
  async () => {
    const f = await fixture("skctl-grants-pty-revoke-");
    try {
      await buildTarget(f);
      await withApprovedPty(f, ":guide", async (session) => {
        session.write("y\n");
        expect(await session.finish()).toBe(0);
      });
      expect(await statePaths(f.stateDir)).toContain("body-grants.json");
      // revoke needs no interaction per specification: piped invocation
      // must succeed — privilege reduction, never expansion.
      const revoked = await cliPipe(f, ["use", "revoke", ":guide"]);
      expect({ exitCode: revoked.exitCode, stderr: revoked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // Observable revocation: the record is gone. The ledger file may be
      // absent or present with empty grants — both legal; forbidden is the
      // record surviving.
      const ledgerText = await readFile(join(f.stateDir, "body-grants.json"), "utf8").catch(
        () => undefined,
      );
      if (ledgerText !== undefined) {
        const ledger = JSON.parse(ledgerText) as { grants?: Record<string, string> };
        expect(Object.keys(ledger.grants ?? {})).toEqual([]);
      }
      // Re-approval after revocation must redo the full preview and
      // confirmation — a grant never resurrects.
      await withApprovedPty(f, ":guide", async (session, text) => {
        expectSkillPreviewBeforePrompt(text, f);
        session.write("n\n");
        await session.finish();
      });
    } finally {
      await f.cleanup();
    }
  },
  ptyRevokeTimeout,
);

test("approve preview rendering evaluates the candidate capture exactly once (composition boundary)", async () => {
  // Regression lock against the display race: everything the preview
  // renders must come from the single capture reviewBody examined — an
  // Effect is not memoized, so a second evaluation could read a different
  // world.
  //
  // Measurement: the fake capture returns an evaluation-counting Effect;
  // the fake reviewBody mirrors the real shape. When approve reaches the
  // prompt, total evaluations must be exactly 1.
  //
  // Boundary discipline: TTY injection only passes the interactive guard;
  // the flow is terminated by the injected stdout throwing at the prompt —
  // no input is simulated and no confirmation happens. Assertions target
  // the evaluation count only.
  let evaluations = 0;
  const candidate = {
    project: { root: "/tmp/unused", resolution: "explicit" },
    kind: "skill",
    address: ":guide",
    disclose: "body",
    requestedBy: { level: "project", file: "/tmp/unused/agent.jsonc", pointer: "/skills/guide" },
    declarations: [{ level: "project", file: "/tmp/unused/agent.jsonc", pointer: "/skills/guide" }],
    body: "---\nname: guide\ndescription: Guide\n---\n\nGuide body.\n",
    target: {
      item: {},
      binding: { id: "team" },
    },
  };
  const writes: string[] = [];
  const code = await runMain(["use", "approve", ":guide"], {
    cwd: "/tmp",
    stdinIsTTY: true,
    stdoutIsTTY: true,
    api: {
      captureBodyCandidate: (() =>
        Effect.suspend(() => {
          evaluations += 1;
          return Effect.succeed(candidate);
        })) as never,
      reviewBody: ((capture: Effect.Effect<typeof candidate, unknown, unknown>) =>
        Effect.gen(function* () {
          const captured = yield* capture;
          return Object.freeze({
            project: captured.project.root,
            kind: captured.kind,
            address: captured.address,
            body: captured.body,
            // Same shape as a real BodyReview: sources come from the
            // reviewed snapshot's target bindings, not a second read.
            sources: [captured.target.binding.id],
            confirm: Effect.void,
          });
        })) as never,
    },
    stdout: {
      write: (value: string) => {
        writes.push(String(value));
        // Writing the prompt ends the flow: rendering is complete and the
        // count is final. confirm is never evaluated.
        if (String(value).includes("[y/N]")) throw new Error("harness stop at prompt");
      },
    },
    stderr: { write() {} },
  });
  // The harness ends the flow at the prompt: non-zero exit is expected, no semantic assertion.
  expect(code).not.toBe(0);
  // The prompt really arrived — the count measures the full render path.
  expect(writes.join("")).toContain("[y/N]");
  // Core assertion: rendering consumes exactly one capture.
  expect(evaluations).toBe(1);
});

test(
  "non-TTY real process refuses approve (piped end-to-end, no runMain injection)",
  async () => {
    const f = await fixture("skctl-grants-pipe-refusal-");
    try {
      await buildTarget(f);
      const before = await snapshotWrites(f);
      // Complementary to the PTY layer: real subprocess, fully piped — no
      // TTY injection anywhere. End-to-end guard of the refusal.
      for (const address of [":guide", "daily"]) {
        const result = await cliPipe(f, ["use", "approve", address]);
        expect({ address, exitCode: result.exitCode }).toEqual({ address, exitCode: 2 });
        expect(result.stderr).toMatch(/interactive|terminal|tty/iu);
        expect(result.stderr).not.toContain("unknown command");
        expect(result.stdout).not.toMatch(promptPattern);
      }
      await expectNoWrites(f, before);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// Core-to-CLI wiring layer: real-process browse consumes grant state
// ---------------------------------------------------------------------------
// Unit-tested ledger, PTY approval and the pure renderer passing separately
// does not prove wiring safety. This layer chains real CLI processes on one
// private state: piped browse → real PTY approve → piped browse verifying
// expansion, degradation and revocation. Assertions target CLI output and
// zero writes only.
//
// Format dependency declared: the degradation reasons "unconfirmed"/"changed"
// appearing as words in the output are the assertion anchors; layout and
// wording belong to the renderer — a failure here exposes a specification
// alignment issue, not a behavior defect.

/** Body markers with no substring relation: sibling's appearing proves it was expanded. */
const SIBLING_MARKER = "SIBLING-BODY-MARKER-e2e9";
const siblingText = `---\nname: sibling\ndescription: Sibling\n---\n\n${SIBLING_MARKER}\n`;

/**
 * guide's V1 body carries every XML special character: the escaping
 * discriminating pair is "escaped form present, raw form absent".
 */
const guideV1RawLine = "Use A & B <tag> \"q\" 'a'.";
const guideV1EscapedLine = "Use A &amp; B &lt;tag&gt; &quot;q&quot; &apos;a&apos;.";
const guideV1Text = `---\nname: guide\ndescription: Guide\n---\n\n${guideV1RawLine}\n`;
const V2_MARKER = "REPLACED-V2-MARKER-77c1";
const guideV2Text = `---\nname: guide\ndescription: Guide\n---\n\n${V2_MARKER}\n`;

/**
 * Extended fixture: sibling, another disclose: body standalone skill that
 * is never approved — the control proving approval expands only the
 * current object.
 */
async function buildE2ETarget(f: Fixture) {
  await mkdir(join(f.project, "skills", "sibling"), { recursive: true });
  await writeFile(join(f.project, "skills", "sibling", "SKILL.md"), siblingText);
  await writeFile(join(f.project, "skills", "guide", "SKILL.md"), guideV1Text);
  await buildTarget(f);
  const install = await cliPipe(f, ["install", "team", "sibling"]);
  if (install.exitCode !== 0)
    throw new Error(`fixture build failed at install sibling: rc=${install.exitCode}`);
  await writeFile(
    join(f.project, "skctl.agent.jsonc"),
    `${JSON.stringify({
      collections: { daily: { disclose: "body" } },
      skills: {
        guide: { source: "team", path: "guide", disclose: "body" },
        sib: { source: "team", path: "sibling", disclose: "body" },
      },
    })}\n`,
  );
}

// End-to-end tests run more real subprocesses: 90s timeout.
const e2eTimeout = 90_000;

test.serial(
  "end-to-end: after approval browse expands the current object, changes degrade, manual read unaffected",
  async () => {
    const f = await fixture("skctl-grants-e2e-browse-");
    try {
      await buildE2ETarget(f);
      // Config byte snapshot before any approve/browse/revoke/load: none of
      // them may change any config byte at any stage. The V2 edit touches the
      // skill body file, outside the snapshot.
      const configBefore = await snapshotWrites(f);

      // -- Stage 1: unapproved. Non-interactive browse carries no bodies; the degradation reason is readable. --
      const before = await cliPipe(f, ["agent", "browse"]);
      expect({ phase: "unapproved", exitCode: before.exitCode }).toEqual({
        phase: "unapproved",
        exitCode: 0,
      });
      // The degradation note must appear so the agent can read why a manual load is needed.
      expect(before.stdout).toContain("unconfirmed");
      // All three body kinds absent: guide, sibling, collection instructions.
      expect(before.stdout).not.toContain(guideV1RawLine);
      expect(before.stdout).not.toContain(guideV1EscapedLine);
      expect(before.stdout).not.toContain(SIBLING_MARKER);
      expect(before.stdout).not.toContain("Run the review steps exactly.");

      // -- Stage 2: real PTY approval of :guide. --
      await withApprovedPty(f, ":guide", async (session) => {
        session.write("y\n");
        expect(await session.finish()).toBe(0);
      });

      // -- Stage 3: browse after approval. The current object expands correctly escaped; nothing else expands. --
      const approved = await cliPipe(f, ["agent", "browse"]);
      expect({ phase: "approved", exitCode: approved.exitCode }).toEqual({
        phase: "approved",
        exitCode: 0,
      });
      // The full approved body appears in escaped form: the XML escaping pair.
      expect(approved.stdout).toContain(guideV1EscapedLine);
      // Raw forms absent — unescaped `&`/`<` in XML output fails here.
      expect(approved.stdout).not.toContain(guideV1RawLine);
      // Only the current object expands: unapproved sibling and collection do not.
      expect(approved.stdout).not.toContain(SIBLING_MARKER);
      expect(approved.stdout).not.toContain("Run the review steps exactly.");
      // Degradation reasons remain readable for unapproved objects.
      expect(approved.stdout).toContain("unconfirmed");

      // -- Stage 4: modify the approved skill's actual source body. --
      await writeFile(join(f.project, "skills", "guide", "SKILL.md"), guideV2Text);
      const changed = await cliPipe(f, ["agent", "browse"]);
      expect({ phase: "changed", exitCode: changed.exitCode }).toEqual({
        phase: "changed",
        exitCode: 0,
      });
      // The changed reason is readable; neither old nor new body may appear
      // automatically — the grant binds the reviewed bytes.
      expect(changed.stdout).toContain("changed");
      expect(changed.stdout).not.toContain(guideV1EscapedLine);
      expect(changed.stdout).not.toContain(V2_MARKER);

      // -- Stage 5: manual load never consults the ledger — the new body reads normally. --
      const loaded = await cliPipe(f, ["agent", "load", ":guide"]);
      expect({ phase: "manual load", exitCode: loaded.exitCode }).toEqual({
        phase: "manual load",
        exitCode: 0,
      });
      // Single-skill load outputs the exact SKILL.md.
      expect(loaded.stdout).toBe(guideV2Text);

      // -- Final check: zero config writes across approve/browse/load. --
      await expectNoConfigWrites(f, configBefore);
    } finally {
      await f.cleanup();
    }
  },
  e2eTimeout,
);

test.serial(
  "end-to-end: after revoke browse degrades back to unapproved and the body disappears",
  async () => {
    const f = await fixture("skctl-grants-e2e-revoke-");
    try {
      await buildE2ETarget(f);
      // Config byte snapshot: the full approve/revoke/browse chain changes no config byte.
      const configBefore = await snapshotWrites(f);
      await withApprovedPty(f, ":guide", async (session) => {
        session.write("y\n");
        expect(await session.finish()).toBe(0);
      });
      // Baseline: approval really expands — excludes fixture-defect false greens.
      const approved = await cliPipe(f, ["agent", "browse"]);
      expect(approved.stdout).toContain(guideV1EscapedLine);
      // revoke reduces privilege: piped non-interactive invocation succeeds.
      const revoked = await cliPipe(f, ["use", "revoke", ":guide"]);
      expect({ exitCode: revoked.exitCode, stderr: revoked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      // Browse after revocation: the body disappears, back to unapproved.
      // A grant never resurrects.
      const after = await cliPipe(f, ["agent", "browse"]);
      expect({ phase: "revoked", exitCode: after.exitCode }).toEqual({
        phase: "revoked",
        exitCode: 0,
      });
      expect(after.stdout).not.toContain(guideV1EscapedLine);
      expect(after.stdout).not.toContain(guideV1RawLine);
      expect(after.stdout).toContain("unconfirmed");
      // changed must not be misreported: revocation is not a content change.
      expect(after.stdout).not.toContain("changed");

      // Final check: zero config writes across the full chain.
      await expectNoConfigWrites(f, configBefore);
    } finally {
      await f.cleanup();
    }
  },
  e2eTimeout,
);
