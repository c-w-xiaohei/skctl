/**
 * Behavioral tests for the disclosure approval preview: terminal-safe
 * escaping of Unicode Cc/Cf, control count before the question, real
 * readline input (y/n/EOF/Ctrl-C), honest output for globally trusted
 * entries and for revoking a missing grant.
 *
 * Division of labor with use-disclosure-grants.test.ts: that file locks the
 * base approve/revoke flow; this file locks display and input semantics.
 * Both drive real PTY or real piped subprocesses with real isolated
 * environments — no injected fake TTY.
 *
 * Specification points, one per test:
 * 1. Every on-screen field's Cc/Cf characters (except LF/TAB; CRLF may
 *    merge CR) render as visible escapes — clear-screen ESC, lone CR,
 *    U+202E, tag characters.
 * 2. The raw byte digest is unchanged: escaping is display-only. Observable
 *    evidence: content with control characters approves successfully and
 *    the size line shows original UTF-8 bytes.
 * 3. When such characters exist their count is written before the
 *    confirmation question — a display obligation, not extra interaction;
 *    one confirmation completes the grant.
 * 4. Real PTY input y/n/EOF/Ctrl-C — the last three write nothing, Ctrl-C
 *    exits with the repo-wide signalStatus convention (128+SIGINT=130).
 * 5. Fully user-global-controlled entries: approve states automatic
 *    expansion needs no authorization — success exit, nothing written.
 * 6. Revoking a nonexistent record outputs honestly and exits 0.
 *
 * Open-format assertions are deliberate: the escape notation belongs to
 * the implementation; what is locked is that raw control characters never
 * reach the terminal and some readable codepoint reference exists.
 */

import { expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TerminalScreen } from "../../../verification/packaged/native-terminal";

const cliEntry = resolve(import.meta.dir, "../src/main.ts");
const promptPattern = /\[y\/N\]/u;

interface Fixture {
  readonly root: string;
  readonly project: string;
  readonly stateDir: string;
  readonly env: Record<string, string>;
  readonly cleanup: () => Promise<void>;
}

async function fixture(prefix: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const project = join(root, "project");
  const stateDir = join(root, "state");
  await mkdir(join(project, "skills", "guide"), { recursive: true });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  // Same privacy verification as use-disclosure-grants: a state directory
  // failing the permission check fails the fixture loudly — fail-closed
  // must not depend on a fixture defect.
  if (process.platform !== "win32" && process.geteuid) {
    const stat = await lstat(stateDir);
    if (!stat.isDirectory() || stat.uid !== process.geteuid() || (stat.mode & 0o077) !== 0)
      throw new Error(`fixture state directory is not private at ${stateDir}`);
  }
  await writeFile(join(project, "skctl.jsonc"), "{}\n");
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
    stateDir,
    env,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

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

/** Standalone skill target: local source, installed, disclose=body. */
async function buildSkillTarget(f: Fixture, skillContent: string) {
  await writeFile(join(f.project, "skills", "guide", "SKILL.md"), skillContent);
  for (const argv of [
    ["source", "register", "local", "team", "./skills"],
    ["install", "team", "guide"],
  ]) {
    const result = await cliPipe(f, argv);
    if (result.exitCode !== 0)
      throw new Error(
        `fixture build failed at ${JSON.stringify(argv)}: rc=${result.exitCode} stderr=${result.stderr}`,
      );
  }
  await writeFile(
    join(f.project, "skctl.agent.jsonc"),
    `${JSON.stringify({ skills: { guide: { source: "team", path: "guide", disclose: "body" } } })}\n`,
  );
}

interface PtySession {
  readonly screen: TerminalScreen;
  readonly write: (input: string) => void;
  readonly transcript: () => string;
  readonly finish: () => Promise<number>;
  readonly cleanup: () => Promise<void>;
}

/**
 * POSIX shell single-quote escaping for one argument inside a `script -c`
 * command string: wrap in single quotes, replacing every embedded single
 * quote with the endquote-escapedquote-reopen idiom. Every byte of the
 * argument survives literally — no expansion, no injection surface,
 * independent of the path's content. This is the standard, complete
 * shell quoting form; correctness does not depend on which characters
 * the paths happen to contain.
 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function spawnPty(
  f: Fixture,
  args: readonly string[],
  options?: { viaScript?: boolean },
): PtySession {
  if (process.platform === "win32")
    throw new Error(
      "PTY evidence requires a POSIX pseudo-terminal; this is a harness limitation, not a behavior result.",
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
  // Two spawn shapes, chosen per use case:
  //
  // Direct: the CLI itself is the PTY child. Used by every y/n/EOF test —
  // byte input and output flow through one terminal layer, which these
  // tests have already proven reliable.
  //
  // viaScript: the PTY child is `script -q -e -c <command> /dev/null`.
  // script(1) is the POSIX world's standard way of giving a command a
  // controlling terminal: it allocates its own inner PTY, makes it the
  // inner session's controlling terminal, and runs the command inside it
  // as the foreground process. That inner terminal is exactly what a real
  // user's terminal provides — including ISIG handling of ^C into SIGINT
  // for the foreground process group — without depending on whether
  // Bun.Terminal establishes a controlling terminal for its own child
  // (an unresolved question that run 010700's byte-injection failure is
  // consistent with). Flags: -q quiet (no start/finish banners), -e
  // propagate the command's exit code as script's own, -c the command
  // string, /dev/null discards the session log — no output file is created
  // anywhere. The command string is assembled with shellQuote on every
  // argument: correctness never depends on which bytes the paths contain.
  // Environment is inherited through script unchanged, and script writes
  // no banners of its own into the transcript under -q.
  const argv = [process.execPath, cliEntry, "--project", f.project, ...args];
  const spawnArgv = options?.viaScript
    ? ["script", "-q", "-e", "-c", argv.map(shellQuote).join(" "), "/dev/null"]
    : argv;
  const child = Bun.spawn(spawnArgv, {
    cwd: f.project,
    env: f.env,
    terminal,
  });
  let settled = false;
  void child.exited.then(() => {
    settled = true;
  });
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

/** Waits until the raw byte stream is quiet for 80ms and satisfies the predicate. */
async function waitTranscript(
  session: PtySession,
  predicate: (text: string) => boolean,
  description: string,
): Promise<string> {
  const deadline = Date.now() + 8000;
  let quiet = 0;
  let last = "";
  while (Date.now() < deadline) {
    const text = session.transcript();
    if (text !== last) {
      last = text;
      quiet = Date.now();
    } else if (Date.now() - quiet >= 80 && predicate(text)) return text;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${description}\n--- transcript ---\n${last}`);
}

async function statePaths(directory: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await visit(join(current, entry.name), relative);
      else found.push(relative);
    }
  };
  await visit(directory, "").catch(() => undefined);
  return found.sort();
}

const ptyTimeout = 45_000;
const ptyLongTimeout = 60_000;

// ---------------------------------------------------------------------------
// 1. Visible escaping of Unicode Cc/Cf (clear-screen ESC, lone CR, U+202E, tag characters)
// ---------------------------------------------------------------------------

test.serial(
  "PTY: clear-screen sequences, lone CR, U+202E and tag characters never reach the terminal as raw bytes",
  async () => {
    // Every control character is constructed with explicit \u{...} escapes:
    // literal invisible characters in source are unreviewable — only explicit
    // escapes make the construction provable. The real Cf tag codepoint is
    // U+E0020 (TAG SPACE, block U+E0001-U+E007F).
    const evil =
      "---\nname: guide\ndescription: Guide\n---\n\n" +
      "clear\nhas\x1b[2Jclear-screen\n" +
      "lone\rcarriage\n" +
      "bidi\u{202e}reversed\n" +
      "tag\u{e0020}hidden\n";
    // Positive construction check: escapes must expand to the exact codepoints.
    expect(evil.includes("\u{202e}")).toBe(true);
    expect(evil.includes("\u{e0020}")).toBe(true);
    const f = await fixture("skctl-review-escape-");
    try {
      await buildSkillTarget(f, evil);
      const rawBytes = Buffer.byteLength(evil);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const raw = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        // Slice the actual preview region before the prompt: readline's own
        // interactive control sequences live after it and are not content
        // leakage — the body's control characters must never appear here.
        const text = raw.slice(0, raw.search(promptPattern));
        // No raw CSI anywhere in the preview region: the CLI emits none of
        // its own, so any ESC is leaked content.
        expect(text).not.toContain("\x1b");
        // No lone CR after stripping CRLF pairs (POSIX ONLCR maps \n to \r\n).
        expect(text.replaceAll("\r\n", "")).not.toContain("\r");
        // Cf characters never appear in raw form.
        expect(text).not.toContain("\u{202e}");
        expect(text).not.toContain("\u{e0020}");
        // Some readable codepoint reference exists — open format by design;
        // bare "esc" is excluded because ordinary words contain it.
        expect(text).toMatch(/u\+?\{?202e\}?|\\x1b|\\u001b|\^\[|escape/iu);
        // The astral Cf escape is locked independently: tag characters are
        // the highest-risk invisible smuggling channel, so their escaped
        // form must be visible alongside the raw-form prohibition above.
        expect(text).toMatch(/\\u\{e0020\}|u\+e0020/iu);
        // Evidence one that the digest is unchanged: the size line shows
        // original UTF-8 bytes, not the escaped inflation.
        expect(text).toContain(`${rawBytes} bytes`);
        // Evidence two: approval completes — the digest is computed from
        // original bytes, so the flow survives display-layer escaping.
        session.write("y\n");
        expect(await session.finish()).toBe(0);
        expect(await statePaths(f.stateDir)).toContain("body-grants.json");
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 2. Control count written before the confirmation question
// ---------------------------------------------------------------------------

test.serial(
  "PTY: the correct control count is written before the confirmation question",
  async () => {
    // Display obligation, not extra interaction: one confirmation completes.
    //
    // Counting scope: all on-screen fields — body, entry, source — count
    // Cc/Cf together (LF/TAB excluded, CRLF counts as one CR). The fixture's
    // address and source are plain ASCII, so the body count is the total:
    // 4 CSI escapes + 1 lone CR + U+202E + U+E0020 = 7. (U+E0000 is
    // unassigned Cn, not Cf — TAG SPACE is the real tag-block Cf.) A fixture
    // distinguishing body-only from all-field counting cannot be built
    // because source ids and aliases reject control characters.
    const counted =
      "---\nname: guide\ndescription: Guide\n---\n\n" +
      "\x1b[2J".repeat(4) +
      "lone\rcarriage\n" +
      "bidi\u{202e}reversed\n" +
      "tag\u{e0020}hidden\n";
    // Fixture pre-run self-checks: construction facts are pinned with the
    // same engine that drives the CLI, so a drift in construction or
    // classification fails loudly here instead of masquerading as an
    // implementation defect. Deliberately independent of the implementation:
    // a self-check using the same mechanism proves nothing.
    // 1. the CSI escape expands to real ESC exactly 4 times;
    // 2. lone CR, U+202E and U+E0020 occur exactly once each;
    // 3. each constructed character's codepoint hits its specified value;
    // 4. the independent count totals exactly 7.
    // Occurrence counts use string splitting, not regex: exactly equivalent
    // for fixed single-character needles, and free of control-character
    // regexes. split(N) on a string with k occurrences yields k+1 pieces.
    expect(counted.split("\x1b").length - 1).toBe(4);
    expect(counted.split("\u{202e}").length - 1).toBe(1);
    expect(counted.split("\u{e0020}").length - 1).toBe(1);
    // Lone CR (not part of CRLF): remove every CRLF pair first, then count
    // the remaining carriage returns — same semantics as the lookahead
    // regex without the control pattern.
    expect(counted.replaceAll("\r\n", "").split("\r").length - 1).toBe(1);
    for (const [char, expected] of [
      ["\x1b", 0x1b],
      ["\r", 0x0d],
      ["\u{202e}", 0x202e],
      ["\u{e0020}", 0xe0020],
    ] as const)
      expect({ char: char.codePointAt(0)!.toString(16), expected: expected.toString(16) }).toEqual({
        char: expected.toString(16),
        expected: expected.toString(16),
      });
    {
      // Explicit Cc/Cf membership written out as an independent construction
      // (not a shared import): the self-check pins this fixture's characters,
      // deliberately duplicating rather than importing the implementation.
      const isControlOrFormat = (code: number): boolean => {
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
        const cf: ReadonlyArray<readonly [number, number]> = [
          [0x00ad, 0x00ad],
          [0x0600, 0x0605],
          [0x061c, 0x061c],
          [0x06dd, 0x06dd],
          [0x070f, 0x070f],
          [0x0890, 0x0891],
          [0x08e2, 0x08e2],
          [0x180e, 0x180e],
          [0x200b, 0x200f],
          [0x202a, 0x202e],
          [0x2060, 0x2064],
          [0x2066, 0x206f],
          [0xfeff, 0xfeff],
          [0xfff9, 0xfffb],
          [0x110bd, 0x110bd],
          [0x110cd, 0x110cd],
          [0x13430, 0x1343f],
          [0x1bca0, 0x1bca3],
          [0x1d173, 0x1d17a],
          [0xe0001, 0xe0001],
          [0xe0020, 0xe007f],
        ];
        for (const [start, end] of cf) if (code >= start && code <= end) return true;
        return false;
      };
      let total = 0;
      for (let index = 0; index < counted.length;) {
        const code = counted.codePointAt(index)!;
        const char = String.fromCodePoint(code);
        if (char !== "\n" && char !== "\t" && isControlOrFormat(code)) total += 1;
        index += char.length;
      }
      expect(total).toBe(7);
    }
    const f = await fixture("skctl-review-count-");
    try {
      await buildSkillTarget(f, counted);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const text = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        const promptIndex = text.search(promptPattern);
        const before = text.slice(0, promptIndex);
        // The count appears before the question: some line associates 7
        // with control semantics. Wording is open; the number and its
        // co-occurrence are locked.
        const lines = before.split(/\r?\n/);
        // The exact complete notice sentence — the user-facing contract —
        // written before the confirmation question.
        expect(lines).toContain("7 hidden or control characters escaped in the display above");
        // One confirmation completes — no extra interaction.
        session.write("y\n");
        expect(await session.finish()).toBe(0);
        // Exactly one prompt in the final transcript: only the full-session
        // count exposes an implementation that asks twice.
        expect((session.transcript().match(/\[y\/N\]/gu) ?? []).length).toBe(1);
        expect(await statePaths(f.stateDir)).toContain("body-grants.json");
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: answering n writes nothing and never grants",
  async () => {
    // The n cell of the y/n/EOF/Ctrl-C matrix, on a preview containing
    // control characters — escaping must not change answer semantics.
    const f = await fixture("skctl-review-decline-");
    try {
      await buildSkillTarget(f, "---\nname: guide\ndescription: Guide\n---\n\nbidi\u{202e}body\n");
      const stateBefore = await statePaths(f.stateDir);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        session.write("n\n");
        await session.finish();
        expect(session.transcript()).not.toContain("Approved");
        expect(await statePaths(f.stateDir)).toEqual(stateBefore);
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 3. EOF and Ctrl-C: zero writes, consistent termination
// ---------------------------------------------------------------------------

test.serial(
  "PTY: EOF (Ctrl-D) at the confirmation prompt declines and writes nothing",
  async () => {
    // EOF reachability: in canonical mode Ctrl-D at line start is a real
    // EOF — readline's close event. Specification: decline, zero writes.
    const f = await fixture("skctl-review-eof-");
    try {
      await buildSkillTarget(f, "---\nname: guide\ndescription: Guide\n---\n\nbody\n");
      const stateBefore = await statePaths(f.stateDir);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        session.write("\x04");
        await session.finish();
        expect(session.transcript()).not.toContain("Approved");
        expect(await statePaths(f.stateDir)).toEqual(stateBefore);
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: Ctrl-C at the confirmation prompt terminates with zero writes and the same exit as other commands",
  async () => {
    // Acceptance semantics: real PTY input of Ctrl-C — \x03 injected as a
    // byte, converted by the line discipline into SIGINT for the foreground
    // process group.
    //
    // Evidence status: byte injection without the script wrapper echoed ^C
    // but the process survived — echo proves only byte consumption, not
    // signal delivery. Whether Bun.Terminal establishes a controlling
    // terminal is undocumented and unresolved; the script wrapper supplies
    // the controlling terminal a real user's terminal provides.
    //
    // Specification: zero writes, exit consistent with other commands —
    // the repo's signalStatus maps SIGINT to 128+2=130. confirm is never
    // evaluated, so zero writes holds trivially.
    const f = await fixture("skctl-review-sigint-");
    try {
      await buildSkillTarget(f, "---\nname: guide\ndescription: Guide\n---\n\nbody\n");
      const stateBefore = await statePaths(f.stateDir);
      // viaScript: script(1) gives the command its own inner controlling
      // terminal and foreground process group — a faithful construction of
      // a real user's terminal. \x03 travels through the outer PTY into
      // script's inner master, whose ISIG turns it into SIGINT for the CLI;
      // -e propagates the command's exit code. Byte injection, 130 and
      // zero-write assertions are unchanged.
      const session = spawnPty(f, ["use", "approve", ":guide"], { viaScript: true });
      try {
        await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        session.write("\x03");
        const exitCode = await session.finish();
        expect(exitCode).toBe(130);
        expect(session.transcript()).not.toContain("Approved");
        expect(await statePaths(f.stateDir)).toEqual(stateBefore);
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 4. Fully user-global-controlled entries: approve states no authorization is needed
// ---------------------------------------------------------------------------

test.serial(
  "PTY: a globally trusted entry approve states automatic expansion needs no authorization and writes no ledger",
  async () => {
    // Global trust chain construction (each requirement of evidence's
    // global verdict): disclose written by the global agent.jsonc, bindings
    // registered in the global config.jsonc, skill root outside the project,
    // host directory and files private.
    // Specification: approve tells the user the entry expands automatically
    // and needs no authorization — success exit, understandable output, no
    // ledger write. A real PTY is required because approve's non-interactive
    // refusal is an existing safety rule: a piped call measures the TTY
    // guard, not the global semantics.
    const f = await fixture("skctl-review-global-");
    try {
      // The skill lives outside the project — a precondition of global control.
      const home = join(f.root, "home");
      const configDir = join(f.root, "xdg-config", "skctl");
      const skills = join(home, "skills", "guide");
      await mkdir(skills, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(skills, "SKILL.md"),
        "---\nname: guide\ndescription: Guide\n---\n\nbody\n",
      );
      const globalConfig = join(configDir, "config.jsonc");
      const globalAgent = join(configDir, "agent.jsonc");
      // Registration is use-independent: bindings live in the global config.
      await writeFile(
        globalConfig,
        `${JSON.stringify({ sources: { team: { kind: "local", path: join(home, "skills"), root: "" } } })}\n`,
      );
      await writeFile(
        globalAgent,
        `${JSON.stringify({ skills: { guide: { source: "team", path: "guide", disclose: "body" } } })}\n`,
      );
      // File privacy for global trust: ownership, single link, no group/other write bits.
      for (const file of [globalConfig, globalAgent]) await chmod(file, 0o600);
      const installed = await cliPipe(f, ["install", "team", "guide"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      const stateBefore = await statePaths(f.stateDir);
      // Real PTY: the interactive guard passes and behavior reaches
      // reviewBody. The notice is not a confirmation prompt — the process
      // must finish without any input.
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const exitCode = await session.finish();
        const transcript = session.transcript();
        expect({ exitCode, transcript }).toEqual({ exitCode: 0, transcript });
        // Honest notice, exact wording: the user-facing sentence is the
        // contract, not any loose combination of keywords.
        expect(transcript).toContain(
          ":guide is fully controlled by your global configuration; " +
            "its body expands automatically and needs no authorization. Nothing was written.",
        );
        // A notice is not a disguised grant: it must not claim approval was written.
        expect(transcript).not.toContain("Approved body disclosure");
        // Never write the ledger: a grant is meaningless for globally trusted entries.
        expect(await statePaths(f.stateDir)).toEqual(stateBefore);
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyLongTimeout,
);

// ---------------------------------------------------------------------------
// 5. Revoking a nonexistent record: honest output, exit 0
// ---------------------------------------------------------------------------

test.serial(
  "pipe: revoking a nonexistent grant reports honestly and exits successfully",
  async () => {
    // Specification: honest output — the user can tell "never existed" from
    // "revoked successfully" — and exit 0.
    const f = await fixture("skctl-review-revoke-missing-");
    try {
      await buildSkillTarget(f, "---\nname: guide\ndescription: Guide\n---\n\nbody\n");
      const stateBefore = await statePaths(f.stateDir);
      const result = await cliPipe(f, ["use", "revoke", ":guide"]);
      expect(result.exitCode).toBe(0);
      // Negative honesty: must not claim a revocation that never happened.
      expect(result.stdout).not.toMatch(/^Revoked body disclosure/mu);
      // Positive honesty: output makes clear no record changed — open wording.
      expect(result.stdout).toContain(
        "No body disclosure grant exists for :guide; nothing changed.",
      );
      // Zero writes: no ledger file is created.
      expect(await statePaths(f.stateDir)).toEqual(stateBefore);
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 6. Escape coverage beyond Cc/Cf: Zl, Zp and Default_Ignorable_Code_Point
// ---------------------------------------------------------------------------

test.serial(
  "PTY: default-ignorable and line/paragraph separators render as visible escapes in the preview",
  async () => {
    // The hostile-invisibility class is wider than Cc/Cf: variation
    // selectors (U+FE0F, U+E0100), Hangul filler (U+3164), combining
    // grapheme joiner (U+034F) are Default_Ignorable_Code_Point — invisible
    // or shape-altering in terminals; Zl (U+2028) and Zp (U+2029) break the
    // user's reading of what one line is. All of them must render as
    // visible escapes exactly like the control characters in test 1.
    //
    // Construction uses explicit \u{...} escapes throughout — literal
    // invisible characters in source are unreviewable.
    const body =
      "---\nname: guide\ndescription: Guide\n---\n\n" +
      `variation sixteen ${String.fromCodePoint(0xfe0f)}text\n` +
      `astral selector ${String.fromCodePoint(0xe0100)}text\n` +
      `hangul filler ${String.fromCodePoint(0x3164)}text\n` +
      `grapheme joiner ${String.fromCodePoint(0x034f)}text\n` +
      `line separator ${String.fromCodePoint(0x2028)}next\n` +
      `paragraph separator ${String.fromCodePoint(0x2029)}next\n`;

    // Positive construction pinning: every escape expands to its specified
    // codepoint exactly once — verified through independent codepoint
    // arithmetic, never regexes over control/format classes.
    for (const code of [0xfe0f, 0xe0100, 0x3164, 0x034f, 0x2028, 0x2029])
      expect(body.split(String.fromCodePoint(code)).length - 1).toBe(1);
    const f = await fixture("skctl-review-ignorable-");
    try {
      await buildSkillTarget(f, body);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const raw = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        const text = raw.slice(0, raw.search(promptPattern));
        // None of the six may reach the terminal in raw form.
        for (const code of [0xfe0f, 0xe0100, 0x3164, 0x034f, 0x2028, 0x2029])
          expect(text).not.toContain(String.fromCodePoint(code));

        // Each one's escaped form must be visible: a readable braced
        // codepoint reference per character.
        // Comparison uses the implementation's actual braced format: hex
        // digits without leading zeros (\u{34f}, not \u{034f}).
        for (const codepoint of ["fe0f", "e0100", "3164", "34f", "2028", "2029"])
          expect(text.toLowerCase()).toContain(`\\u{${codepoint}}`);
        // The display count covers them too: six escapable characters in
        // the body, none anywhere else on screen.
        // The exact complete notice sentence — the user-facing contract —
        // within the region before the confirmation question.
        const before = text.split(/\r?\n/);
        expect(before).toContain("6 hidden or control characters escaped in the display above");
        session.write("n\n");
        await session.finish();
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 7. CRLF-clean bodies carry no hidden-character notice; the count line uses
//    the exact required wording and matches the actual number of escapes
// ---------------------------------------------------------------------------

test.serial(
  "PTY: a CRLF-only body produces no hidden-character notice",
  async () => {
    // CRLF is a legitimate line ending, not a hidden character: a body whose
    // only non-printing content is CRLF pairs must not be flagged at all.
    // The count rule and the display rule share one definition — a CR inside
    // CRLF is not counted and not escaped.
    const clean = "---\r\nname: guide\r\ndescription: Guide\r\n---\r\n\r\nplain body\r\n";
    const f = await fixture("skctl-review-crlf-clean-");
    try {
      await buildSkillTarget(f, clean);
      // Real preconditions against a vacuous pass: the file on disk must
      // still carry CRLF pairs, and the previewed body must be the exact
      // original bytes — if capture ever normalized line endings, the size
      // line could not equal the fixture byte length and this test would
      // fail loudly instead of passing vacuously.
      const disk = await readFile(join(f.project, "skills", "guide", "SKILL.md"));
      expect(disk.includes("\r\n")).toBe(true);
      expect(Buffer.byteLength(clean, "utf8")).toBe(disk.length);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const raw = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        const text = raw.slice(0, raw.search(promptPattern));
        // Precondition conclusion: the previewed body is the original
        // byte-exact content, so the CRLF pairs really reached the display.
        expect(text).toContain(`${Buffer.byteLength(clean, "utf8")} bytes`);
        expect(text).not.toContain("hidden or control characters");
        // The lone-CR escape never appears either: every CR in this body is
        // part of a CRLF pair and renders as part of the line ending.
        expect(text).not.toContain("\\u{d}");
        session.write("n\n");
        await session.finish();
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: the count line says hidden or control characters and equals the number of escapes actually displayed",
  async () => {
    // Two obligations in one test:
    // 1. The notice uses the exact wording fragment "hidden or control
    //    characters" — the user-facing sentence is part of the contract.
    // 2. The number is not a claim but a measurement: it must equal the
    //    count of escape sequences actually visible in the display. The
    //    body below has exactly 3 escapable characters (2 ESC + 1 U+202E)
    //    plus a CRLF pair and a TAB that must NOT count.
    const body =
      "---\nname: guide\ndescription: Guide\n---\n\n" +
      "tabbed\tline\r\n" +
      "\x1b[2J\x1b[2J" +
      `bidi${String.fromCodePoint(0x202e)}text\n`;
    const f = await fixture("skctl-review-count-exact-");
    try {
      await buildSkillTarget(f, body);
      const session = spawnPty(f, ["use", "approve", ":guide"]);
      try {
        const raw = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        const text = raw.slice(0, raw.search(promptPattern));
        const lines = text.split(/\r?\n/);
        const notice = lines.find((line) => line.includes("hidden or control characters"));
        expect(notice).toBeDefined();
        // The number in the notice equals the number of \u{...} escapes
        // actually rendered: count consistency, not just presence.
        const displayed = Number((notice!.match(/\d+/) ?? ["-1"])[0]);
        const escapes = (text.match(/\\u\{[0-9a-f]+\}/giu) ?? []).length;
        expect(displayed).toBeGreaterThan(0);
        expect(displayed).toBe(escapes);
        // CRLF and TAB contribute nothing: with 2 ESC + 1 U+202E the exact
        // count is 3 — any CR or TAB leaking into the count breaks equality.
        expect(displayed).toBe(3);
        session.write("n\n");
        await session.finish();
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 8. Dynamic addresses containing U+202E never render raw: approve, global
//    notice and revoke output all escape them visibly
// ---------------------------------------------------------------------------

/** Builds a standalone skill target whose registration alias contains U+202E. */
async function buildBidiAliasTarget(f: Fixture) {
  await writeFile(
    join(f.project, "skills", "guide", "SKILL.md"),
    "---\nname: guide\ndescription: Guide\n---\n\nbody\n",
  );
  for (const argv of [
    ["source", "register", "local", "team", "./skills"],
    ["install", "team", "guide"],
  ]) {
    const result = await cliPipe(f, argv);
    if (result.exitCode !== 0)
      throw new Error(
        `fixture build failed at ${JSON.stringify(argv)}: rc=${result.exitCode} stderr=${result.stderr}`,
      );
  }
  // The alias literally contains U+202E. Capture-time validation rejects
  // only empty aliases and colon separators — a bidi alias is structurally
  // legal input the display layer must survive.
  await writeFile(
    join(f.project, "skctl.agent.jsonc"),
    `${JSON.stringify({ skills: { [`rev${String.fromCodePoint(0x202e)}iew`]: { source: "team", path: "guide", disclose: "body" } } })}\n`,
  );
}

test.serial(
  "PTY: an approve address containing U+202E never renders the raw character anywhere on screen",
  async () => {
    // The entry line interpolates the address — a bidi override inside it
    // would invert what the user believes they are approving. The escaped
    // form must be visible instead, and approval of the exact raw address
    // must still work end to end.
    const f = await fixture("skctl-review-bidi-approve-");
    try {
      await buildBidiAliasTarget(f);
      const session = spawnPty(f, ["use", "approve", `:rev${String.fromCodePoint(0x202e)}iew`]);
      try {
        const raw = await waitTranscript(session, (value) => promptPattern.test(value), "prompt");
        const text = raw.slice(0, raw.search(promptPattern));
        expect(text).not.toContain(String.fromCodePoint(0x202e));
        expect(text.toLowerCase()).toContain("\\u{202e}");
        session.write("y\n");
        expect(await session.finish()).toBe(0);
        expect(await statePaths(f.stateDir)).toContain("body-grants.json");
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "pipe: revoking an address containing U+202E escapes it in the output",
  async () => {
    // revoke interpolates the address into both outcome sentences. The raw
    // bidi override must never be echoed; a visible escape takes its place.
    // The grant is real (approved through the PTY first) so both the escape
    // and the revocation semantics are exercised together.
    const f = await fixture("skctl-review-bidi-revoke-");
    try {
      await buildBidiAliasTarget(f);
      const approval = spawnPty(f, ["use", "approve", `:rev${String.fromCodePoint(0x202e)}iew`]);
      try {
        await waitTranscript(approval, (value) => promptPattern.test(value), "prompt");
        approval.write("y\n");
        expect(await approval.finish()).toBe(0);
      } finally {
        await approval.cleanup();
      }
      const result = await cliPipe(f, ["use", "revoke", `:rev${String.fromCodePoint(0x202e)}iew`]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain(String.fromCodePoint(0x202e));
      expect(result.stdout).toContain(
        `Revoked body disclosure for :rev${String.raw`\u{202e}`}iew.`,
      );
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "PTY: the global-trust notice escapes a U+202E address instead of echoing it raw",
  async () => {
    // The global notice interpolates the address too. Same chain as the
    // existing global test, but the registration alias carries U+202E:
    // the notice must render its escaped form, never the raw override.
    const f = await fixture("skctl-review-bidi-global-");
    try {
      const home = join(f.root, "home");
      const configDir = join(f.root, "xdg-config", "skctl");
      const skills = join(home, "skills", "guide");
      await mkdir(skills, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(skills, "SKILL.md"),
        "---\nname: guide\ndescription: Guide\n---\n\nbody\n",
      );
      const globalConfig = join(configDir, "config.jsonc");
      const globalAgent = join(configDir, "agent.jsonc");
      await writeFile(
        globalConfig,
        `${JSON.stringify({ sources: { team: { kind: "local", path: join(home, "skills"), root: "" } } })}\n`,
      );
      await writeFile(
        globalAgent,
        `${JSON.stringify({ skills: { [`rev${String.fromCodePoint(0x202e)}iew`]: { source: "team", path: "guide", disclose: "body" } } })}\n`,
      );
      for (const file of [globalConfig, globalAgent]) await chmod(file, 0o600);
      const installed = await cliPipe(f, ["install", "team", "guide"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      const session = spawnPty(f, ["use", "approve", `:rev${String.fromCodePoint(0x202e)}iew`]);
      try {
        const exitCode = await session.finish();
        const transcript = session.transcript();
        expect(exitCode).toBe(0);
        expect(transcript).not.toContain(String.fromCodePoint(0x202e));
        expect(transcript).toContain(
          `rev${String.raw`\u{202e}`}iew is fully controlled by your global configuration; ` +
            "its body expands automatically and needs no authorization. Nothing was written.",
        );
      } finally {
        await session.cleanup();
      }
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

// ---------------------------------------------------------------------------
// 9. use list --effective: requested versus actual disclosure, honestly
// ---------------------------------------------------------------------------
//
// Field discipline: the listing is tab-separated — address, then one field
// per fact. Every assertion extracts one field by its exact label at a tab
// boundary and compares the whole value with strict equality. Nothing ever
// borrows across fields: "requested body" must not satisfy an effective
// expectation, and an effective guess such as "unconfirmed" is not a level.
//
// Evidence discipline: a listing verdict is only meaningful against the
// observable expansion itself, so every approval-path test first proves
// through real piped browse that the body did expand (or degrade) before
// trusting what the listing reports.

/**
 * One field of a tab-separated effective-listing line, by exact label at a
 * field start: the value is everything up to the next tab or end of line.
 * Absent or malformed lines fail the caller's equality assertions directly.
 */
function fieldOf(line: string | undefined, label: string): string | undefined {
  if (line === undefined) return undefined;
  const prefix = `${label} `;
  for (const field of line.split("\t").slice(1)) {
    if (field.startsWith(prefix)) return field.slice(prefix.length);
  }
  return undefined;
}

/** The one output line an effective listing must produce for one address. */
function effectiveLine(stdout: string, address: string): string | undefined {
  return stdout.split("\n").find((line) => line.startsWith(`${address}\t`));
}

/** Real PTY approval of one address through the full confirmation. */
async function approvePty(f: Fixture, address: string) {
  const approval = spawnPty(f, ["use", "approve", address]);
  try {
    await waitTranscript(approval, (value) => promptPattern.test(value), "prompt");
    approval.write("y\n");
    expect(await approval.finish()).toBe(0);
  } finally {
    await approval.cleanup();
  }
}

// Unique body markers: plain letters and dashes pass XML escaping byte-identical.
const EFF_V1 = "EFFECTIVE-V1-MARKER-1a2b";
const EFF_V2 = "EFFECTIVE-V2-MARKER-3c4d";
const effV1Text = `---\nname: guide\ndescription: Guide\n---\n\n${EFF_V1}\n`;
const effV2Text = `---\nname: guide\ndescription: Guide\n---\n\n${EFF_V2}\n`;

test.serial(
  "pipe: an unapproved body request lists requested body with effective description before any grant",
  async () => {
    // The two levels are genuinely distinct: the user asked for body, but
    // without a grant nothing expands — the honest effective level is
    // description, never the request echoed back and never a vague verdict.
    const f = await fixture("skctl-review-eff-before-");
    try {
      await buildSkillTarget(f, effV1Text);
      // Baseline evidence that nothing expands: browse shows the degradation
      // reason and the body marker is absent — the listing verdict is then
      // measured against real behavior, not against itself.
      const browse = await cliPipe(f, ["agent", "browse"]);
      expect(browse.exitCode).toBe(0);
      expect(browse.stdout).not.toContain(EFF_V1);
      const result = await cliPipe(f, ["use", "list", "--effective"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const line = effectiveLine(result.stdout, ":guide");
      expect(fieldOf(line, "requested")).toBe("body");
      expect(fieldOf(line, "effective")).toBe("description");
      // The degradation carries its reason in the catalog's own vocabulary.
      expect(fieldOf(line, "reason")).toBe("unconfirmed");
      // The source of the disclose setting is the file that wrote it, and
      // the entry's registration names the same file.
      expect(fieldOf(line, "source")).toContain("skctl.agent.jsonc");
      expect(fieldOf(line, "registered")).toContain("skctl.agent.jsonc");
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "pipe: after a real PTY approval the effective listing shows effective body",
  async () => {
    // The grant is real — approved through the full PTY confirmation — so
    // the listing's effective level is a measurement of the actual ledger,
    // not a restatement of the request.
    const f = await fixture("skctl-review-eff-after-");
    try {
      await buildSkillTarget(f, effV1Text);
      await approvePty(f, ":guide");
      // Evidence that the grant truly took effect: real piped browse carries
      // the approved body. Without this baseline an effective-body verdict
      // could be a restatement of the request.
      const browse = await cliPipe(f, ["agent", "browse"]);
      expect(browse.exitCode).toBe(0);
      expect(browse.stdout).toContain(EFF_V1);
      const result = await cliPipe(f, ["use", "list", "--effective"]);
      expect(result.exitCode).toBe(0);
      const line = effectiveLine(result.stdout, ":guide");
      expect(fieldOf(line, "requested")).toBe("body");
      expect(fieldOf(line, "effective")).toBe("body");
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "pipe: content drift after approval degrades the effective level back to description",
  async () => {
    // A grant binds exact bytes: a local Source's content is read live, so
    // rewriting SKILL.md is the complete drift — no update apply exists in
    // the causal chain. The user must see degraded truth, not a stale grant
    // presented as valid.
    const f = await fixture("skctl-review-eff-drift-");
    try {
      await buildSkillTarget(f, effV1Text);
      await approvePty(f, ":guide");
      // Evidence the original grant really worked before any drift: the V1
      // body expands in a real piped browse.
      const expanded = await cliPipe(f, ["agent", "browse"]);
      expect(expanded.stdout).toContain(EFF_V1);
      // Real drift: the skill content changes after the grant was issued.
      // Evidence that the world really changed: neither body expands now.
      await writeFile(join(f.project, "skills", "guide", "SKILL.md"), effV2Text);
      const degraded = await cliPipe(f, ["agent", "browse"]);
      expect(degraded.exitCode).toBe(0);
      expect(degraded.stdout).not.toContain(EFF_V1);
      expect(degraded.stdout).not.toContain(EFF_V2);
      const result = await cliPipe(f, ["use", "list", "--effective"]);
      expect(result.exitCode).toBe(0);
      const line = effectiveLine(result.stdout, ":guide");
      expect(fieldOf(line, "requested")).toBe("body");
      expect(fieldOf(line, "effective")).toBe("description");
      // The degradation reports the changed-content reason, distinctly from
      // a never-confirmed entry.
      expect(fieldOf(line, "reason")).toBe("changed");
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "pipe: a globally controlled entry shows effective body without any private grant",
  async () => {
    // Global trust is a real authorization path: the effective level is body
    // with no ledger entry at all, and the source names the global file.
    const f = await fixture("skctl-review-eff-global-");
    try {
      const home = join(f.root, "home");
      const configDir = join(f.root, "xdg-config", "skctl");
      const skills = join(home, "skills", "guide");
      await mkdir(skills, { recursive: true, mode: 0o700 });
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(join(skills, "SKILL.md"), effV1Text);
      const globalConfig = join(configDir, "config.jsonc");
      const globalAgent = join(configDir, "agent.jsonc");
      await writeFile(
        globalConfig,
        `${JSON.stringify({ sources: { team: { kind: "local", path: join(home, "skills"), root: "" } } })}\n`,
      );
      await writeFile(
        globalAgent,
        `${JSON.stringify({ skills: { guide: { source: "team", path: "guide", disclose: "body" } } })}\n`,
      );
      for (const file of [globalConfig, globalAgent]) await chmod(file, 0o600);
      const installed = await cliPipe(f, ["install", "team", "guide"]);
      if (installed.exitCode !== 0)
        throw new Error(
          `fixture install failed: rc=${installed.exitCode} stderr=${installed.stderr}`,
        );
      expect(await statePaths(f.stateDir)).not.toContain("body-grants.json");
      // Evidence the expansion really happens on this trust path: real piped
      // browse carries the body with no ledger at all.
      const browse = await cliPipe(f, ["agent", "browse"]);
      expect(browse.exitCode).toBe(0);
      expect(browse.stdout).toContain(EFF_V1);
      const result = await cliPipe(f, ["use", "list", "--effective"]);
      expect(result.exitCode).toBe(0);
      const line = effectiveLine(result.stdout, ":guide");
      expect(fieldOf(line, "requested")).toBe("body");
      expect(fieldOf(line, "effective")).toBe("body");
      expect(fieldOf(line, "source")).toContain("agent.jsonc");
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);

test.serial(
  "pipe: an entry-specific description appears in the effective listing with its own source",
  async () => {
    // disclose is not the only setting a use entry carries: when the user
    // overrides the entry description, the effective listing must surface
    // that fact and name the file the override came from — a listing that
    // shows only disclosure levels hides half of what use entries are.
    const f = await fixture("skctl-review-eff-description-");
    try {
      await buildSkillTarget(f, effV1Text);
      // Entry-level description override written by the project agent file.
      await writeFile(
        join(f.project, "skctl.agent.jsonc"),
        `${JSON.stringify({
          skills: {
            guide: {
              source: "team",
              path: "guide",
              disclose: "body",
              description: "Entry specific description",
            },
          },
        })}\n`,
      );
      const result = await cliPipe(f, ["use", "list", "--effective"]);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const line = effectiveLine(result.stdout, ":guide");
      // The override text itself is visible in its own field — the user can
      // recognize their own words, not merely that some override exists.
      expect(fieldOf(line, "description")).toBe("Entry specific description");
      // Each setting names the file that wrote it: the description override
      // and the disclose setting both came from the project agent file.
      expect(fieldOf(line, "description-source")).toContain("skctl.agent.jsonc");
      expect(fieldOf(line, "source")).toContain("skctl.agent.jsonc");
      expect(fieldOf(line, "registered")).toContain("skctl.agent.jsonc");
      // And the disclosure fields still parse strictly on the same line.
      expect(fieldOf(line, "requested")).toBe("body");
      expect(fieldOf(line, "effective")).toBe("description");
    } finally {
      await f.cleanup();
    }
  },
  ptyTimeout,
);
