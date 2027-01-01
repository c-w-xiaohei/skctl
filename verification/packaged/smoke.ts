import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nativeTerminal, type NativeDriver } from "./native-terminal";
import { buildEvidence, writeEvidenceReport } from "./evidence";

export const packagedChecks = [
  { name: "native-artifact" },
  { name: "local-register-discover-install" },
  { name: "collection-use-agent-browse-load-read" },
  { name: "agent-run" },
  { name: "agent-download" },
  { name: "tui-start-render-input-exit" },
  { name: "cli-without-tui-and-installed-handoff" },
] as const;

export function expectedArtifactName(
  currentPlatform = process.platform,
  currentArch = process.arch,
): string {
  if (currentPlatform === "linux") return `skctl-linux-${currentArch}`;
  if (currentPlatform === "darwin") return `skctl-darwin-${currentArch}`;
  if (currentPlatform === "win32") return `skctl-windows-${currentArch}.exe`;
  throw new Error(`Unsupported native platform ${currentPlatform}-${currentArch}`);
}

export type SmokeOptions = {
  readonly artifact: string;
  readonly tuiArtifact: string;
  readonly outputRoot: string;
  readonly evidenceDir?: string;
  readonly manifest?: string;
  readonly buildForEvidence?: boolean;
};

export function parseSmokeOptions(argv: readonly string[]): SmokeOptions {
  let artifact: string | undefined;
  let tuiArtifact: string | undefined;
  let outputRoot: string | undefined;
  let evidenceDir: string | undefined;
  let manifest: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === "--artifact") artifact = argv[++index];
    else if (value === "--tui-artifact") tuiArtifact = argv[++index];
    else if (value === "--output-root") outputRoot = argv[++index];
    else if (value === "--evidence-dir") evidenceDir = argv[++index];
    else if (value === "--manifest") manifest = argv[++index];
    else throw new Error(`Unknown option ${value}`);
  }
  const buildForEvidence = !artifact && !!evidenceDir;
  if (buildForEvidence) artifact = resolve(import.meta.dir, "../../dist", expectedArtifactName());
  if (buildForEvidence)
    tuiArtifact = resolve(
      import.meta.dir,
      "../../dist",
      expectedArtifactName().replace("skctl-", "sktui-"),
    );
  if (evidenceDir && !outputRoot) outputRoot = join(evidenceDir, "fixture-runtime");
  if (!artifact || !isAbsolute(artifact)) throw new Error("--artifact must be an absolute path");
  if (!outputRoot || !isAbsolute(outputRoot))
    throw new Error("--output-root must be an absolute path");
  if (!tuiArtifact || !isAbsolute(tuiArtifact))
    throw new Error("--tui-artifact must be an absolute path");
  if (evidenceDir && !isAbsolute(evidenceDir))
    throw new Error("--evidence-dir must be an absolute path");
  if (manifest && (!evidenceDir || !isAbsolute(manifest)))
    throw new Error("--manifest requires an evidence directory and absolute path");
  if (
    evidenceDir &&
    (resolve(evidenceDir) === resolve(outputRoot) ||
      resolve(evidenceDir).startsWith(resolve(outputRoot) + sep))
  )
    throw new Error("--evidence-dir must be outside the disposable output root");
  return {
    artifact: resolve(artifact),
    tuiArtifact: resolve(tuiArtifact),
    outputRoot: resolve(outputRoot),
    ...(evidenceDir
      ? {
          evidenceDir: resolve(evidenceDir),
          manifest: manifest ?? join(evidenceDir, "worktree-manifest.json"),
          buildForEvidence,
        }
      : {}),
  };
}

function isolatedEnvironment(outputRoot: string): Record<string, string> {
  return {
    ...process.env,
    BUN_CONFIG_DISABLE: "1",
    SKCTL_AGENT: "packaged-smoke",
    SKCTL_AGENT_VERSION: "1",
    SKCTL_STATE_DIR: join(outputRoot, "state"),
    XDG_CONFIG_HOME: join(outputRoot, "xdg-config"),
    XDG_STATE_HOME: join(outputRoot, "xdg-state"),
    HOME: join(outputRoot, "home"),
  } as Record<string, string>;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function terminalControllerSource(target = process.platform): string {
  if (target !== "win32") throw new Error(`ConPTY controller is Windows-only: ${target}`);
  return `#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <consoleapi2.h>
#include <stdio.h>
static void close_handle(HANDLE *handle) { if (*handle && *handle != INVALID_HANDLE_VALUE) { CloseHandle(*handle); *handle = NULL; } }
static void close_console(HPCON *console) { if (*console) { ClosePseudoConsole(*console); *console = NULL; } }
int main(int argc, char **argv) {
  if (argc != 3 && argc != 4) return 2;
  SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE }; HANDLE inputRead = NULL, inputWrite = NULL, outputRead = NULL, outputWrite = NULL;
  HPCON console = NULL; STARTUPINFOEXA startup = { .StartupInfo = { .cb = sizeof(startup) } }; SIZE_T bytes = 0;
  PROCESS_INFORMATION process = { 0 }; FILE *out = NULL; int attrReady = 0, timedOut = 0, result = 3;
  if (!CreatePipe(&inputRead, &inputWrite, &sa, 0) || !CreatePipe(&outputRead, &outputWrite, &sa, 0)) goto cleanup;
  COORD size = { 120, 40 }; if (CreatePseudoConsole(size, inputRead, outputWrite, 0, &console) != S_OK) goto cleanup;
  close_handle(&inputRead); close_handle(&outputWrite);
  InitializeProcThreadAttributeList(NULL, 1, 0, &bytes); startup.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, bytes);
  if (!startup.lpAttributeList || InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &bytes) != TRUE) goto cleanup;
  attrReady = 1;
  if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, console, sizeof(console), NULL, NULL)) goto cleanup;
  char command[32768]; snprintf(command, sizeof(command), "%c%s%c %s", 34, argv[1], 34, argc == 4 ? argv[3] : "");
  if (!CreateProcessA(NULL, command, NULL, NULL, FALSE, EXTENDED_STARTUPINFO_PRESENT, NULL, NULL, &startup.StartupInfo, &process)) goto cleanup;
  DeleteProcThreadAttributeList(startup.lpAttributeList); attrReady = 0; HeapFree(GetProcessHeap(), 0, startup.lpAttributeList); startup.lpAttributeList = NULL;
  out = fopen(argv[2], "wb"); if (!out) { TerminateProcess(process.hProcess, 125); WaitForSingleObject(process.hProcess, INFINITE); result = 5; goto cleanup; }
  DWORD read, exitCode = STILL_ACTIVE, wrote; char buffer[4096]; ULONGLONG start = GetTickCount64(), screenAt = 0; int screen = 0, sent = 0;
  while (exitCode == STILL_ACTIVE) {
    while (PeekNamedPipe(outputRead, NULL, 0, NULL, &read, NULL) && read && ReadFile(outputRead, buffer, sizeof(buffer), &read, NULL)) { fwrite(buffer, 1, read, out); fflush(out); for (DWORD i = 0; i + 7 < read; i++) if (!memcmp(buffer + i, "\\033[?1049h", 8)) screen = 1; }
    if (screen && !screenAt) screenAt = GetTickCount64();
    if (!sent && screenAt && GetTickCount64() - screenAt >= 100) { char ctrlc = 3; if (WriteFile(inputWrite, &ctrlc, 1, &wrote, NULL) && wrote == 1) sent = 1; else { TerminateProcess(process.hProcess, 126); WaitForSingleObject(process.hProcess, INFINITE); result = 6; goto cleanup; } }
    if (GetTickCount64() - start >= 10000) { timedOut = 1; TerminateProcess(process.hProcess, 124); WaitForSingleObject(process.hProcess, INFINITE); result = 124; break; }
    GetExitCodeProcess(process.hProcess, &exitCode); Sleep(10);
  }
  close_handle(&inputWrite);
  close_console(&console);
  ULONGLONG drainStart = GetTickCount64(); int drainDone = 0;
  while (!drainDone) {
    BOOL available = PeekNamedPipe(outputRead, NULL, 0, NULL, &read, NULL);
    if (!available) {
      DWORD error = GetLastError();
      if (error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED) drainDone = 1;
      else { result = 127; drainDone = 1; }
    } else if (read) {
      if (!ReadFile(outputRead, buffer, sizeof(buffer), &read, NULL)) {
        DWORD error = GetLastError();
        if (error == ERROR_BROKEN_PIPE || error == ERROR_PIPE_NOT_CONNECTED) drainDone = 1;
        else { result = 127; drainDone = 1; }
      } else if (read) fwrite(buffer, 1, read, out);
    } else if (GetTickCount64() - drainStart >= 2000) { result = 127; drainDone = 1; }
    else Sleep(10);
  }
  if (!timedOut && result != 127) result = (int)exitCode;
cleanup:
  if (out) fclose(out);
  if (attrReady) DeleteProcThreadAttributeList(startup.lpAttributeList);
  if (startup.lpAttributeList) HeapFree(GetProcessHeap(), 0, startup.lpAttributeList);
  close_handle(&inputWrite); close_handle(&outputRead); close_handle(&inputRead); close_handle(&outputWrite);
  close_handle(&process.hThread); close_handle(&process.hProcess);
  close_console(&console);
  return result;
}
`;
}

type NativeMode = "cold" | "reader";

async function tui(
  artifact: string,
  outputRoot: string,
  mode: NativeMode,
  evidenceDir?: string,
  args: readonly string[] = [],
  absent = false,
  journeyName: string = mode,
) {
  if (absent && process.platform !== "win32") {
    const chunks: Uint8Array[] = [];
    const terminal = new Bun.Terminal({
      cols: 120,
      rows: 40,
      data(_terminal, bytes) {
        chunks.push(bytes.slice());
      },
    });
    const child = Bun.spawn([artifact, ...args], {
      cwd: join(outputRoot, "fixture-project"),
      env: { ...isolatedEnvironment(outputRoot), PATH: "" },
      terminal,
    });
    try {
      const status = await Promise.race([
        child.exited,
        Bun.sleep(8000).then(() => {
          throw new Error("Missing-TUI launch timed out");
        }),
      ]);
      const text = Buffer.concat(chunks).toString();
      assert(
        status === 1 && text.includes("sktui is not installed") && !text.includes("\x1b[?1049h"),
        "CLI missing-TUI behavior differs",
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await child.exited;
      }
      terminal.close();
    }
    return;
  }
  if (process.platform !== "win32") {
    await nativeTerminal(
      artifact,
      join(outputRoot, "fixture-project"),
      isolatedEnvironment(outputRoot),
      evidenceDir ?? outputRoot,
      journeyName,
      (driver) => nativeJourney(driver, mode, outputRoot),
      args,
    );
    return;
  }
  const source = join(outputRoot, "pty-controller.c");
  const controller = join(outputRoot, "pty-controller.exe");
  const transcript = join(outputRoot, `tui-${mode}.typescript`);
  await writeFile(source, terminalControllerSource());
  const compile = Bun.spawn(["cl", "/nologo", source, "/Fe:" + controller], {
    cwd: outputRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [compileCode, _stdout, compileError] = await Promise.all([
    compile.exited,
    new Response(compile.stdout).text(),
    new Response(compile.stderr).text(),
  ]);
  assert(compileCode === 0, `Unable to bootstrap Windows ConPTY controller: ${compileError}`);
  const windowsArgs = args
    .map((argument) => `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`)
    .join(" ");
  const child = Bun.spawn([controller, artifact, transcript, windowsArgs], {
    cwd: join(outputRoot, "fixture-project"),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...isolatedEnvironment(outputRoot), ...(absent ? { PATH: "" } : {}) },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const rendered = `${await readFile(transcript, "utf8")}${stdout}`;
  if (absent) {
    assert(
      exitCode === 1 &&
        rendered.includes("sktui is not installed") &&
        !rendered.includes("\x1b[?1049h"),
      "CLI missing-TUI behavior differs",
    );
    return;
  }
  assert(exitCode === 0 || exitCode === 130, `TUI ${mode} exited ${exitCode}: ${stderr}`);
  assert(
    rendered.includes("\x1b[?1049h") && rendered.includes("\x1b[?1049l"),
    "TUI did not restore its alternate screen",
  );
}

async function nativeJourney(driver: NativeDriver, mode: NativeMode, outputRoot: string) {
  const escape = () => driver.key("\x1b");
  const clickVisible = async (label: string) => {
    const rows = driver.text().split("\n");
    const row = rows.findIndex((line) => line.includes(label));
    assert(row >= 0, `Visible UI label ${label} is absent`);
    await driver.click(label, row + 1);
  };
  // Settings categories share names with the top navigation tabs; the
  // category row is the lower occurrence on screen.
  const clickVisibleLast = async (label: string) => {
    const rows = driver.text().split("\n");
    // ES2022 target has no findLastIndex: walk backwards for the same last match.
    let row = -1;
    for (let index = rows.length - 1; index >= 0; index--)
      if (rows[index].includes(label)) {
        row = index;
        break;
      }
    assert(row >= 0, `Visible UI label ${label} is absent`);
    await driver.click(label, row + 1);
  };
  const chooseScope = async (scope: "Global" | "Project" | "Local") => {
    const scopeLabel = driver.text().match(/(?:Scope: )?(?:Global|Project|Local) ▾/)?.[0];
    assert(scopeLabel, "Visible Scope trigger is absent");
    const current = scopeLabel.replace(/^Scope: /, "").replace(/ ▾$/, "");
    await clickVisible(scopeLabel);
    // The write destinations offered here are Global, Project and Local —
    // "workspace" is a reading context, never a scope menu choice. Menu rows
    // are driven by keys: the exact commit semantics of a mouse click on a
    // SelectRenderable item are not the contract under verification.
    await driver.frame("scope-choices", ["Scope", "Global", "Project", "Local"]);
    const order = ["Global", "Project", "Local"] as const;
    const steps =
      order.indexOf(scope as (typeof order)[number]) -
      order.indexOf(current as (typeof order)[number]);
    for (let count = 0; count < Math.abs(steps); count++)
      await driver.key(steps > 0 ? "\x1b[B" : "\x1b[A");
    await driver.key("\r");
  };
  const openPage = async (
    page: "Skills" | "Sources" | "Collections" | "Config Sources" | "Integrations" | "Settings",
  ) => {
    // The tab strip is the single row naming every workspace page. Exact
    // padding is not part of the caption contract, and Enter after the click
    // is intentionally absent: activation hands focus to page content, where
    // Enter would open whatever row happens to be first.
    const rows = driver.text().split("\n");
    const navRow = rows.findIndex((line) =>
      ["Skills", "Collections", "Sources", "Updates", "Agent", "Settings"].every((name) =>
        line.includes(name),
      ),
    );
    assert(navRow >= 0, "Workspace navigation tabs are absent");
    await driver.click(page, navRow + 1);
  };
  const activateAllSkills = async () => {
    await openPage("Skills");
    await driver.frame("all-skills", ["fixture"]);
  };
  const responsive = async (name: string, required: readonly string[]) => {
    for (const [width, height] of [
      [80, 24],
      [43, 30],
      [120, 40],
    ] as const) {
      await driver.resize(width, height);
      await driver.frame(name, required);
    }
  };
  // The workspace starts on the Skills page. Cold journeys launch before the
  // fixture is installed, so the empty library is the first-run guidance;
  // every other mode starts after installation, where the single installed
  // Skill fills the browser and the detail pane already shows its Content
  // and Resources tabs. The scope menu lives on the Settings page.
  if (mode === "cold") await driver.frame("startup", ["Skills", "Add your first Source"]);
  else await driver.frame("startup", ["Skills (1)", "fixture", "Fixture", "Content", "Resources"]);
  if (mode === "cold") {
    const path = join(outputRoot, "fixture-project", "skctl.jsonc");
    const before = await readFile(path, "utf8");
    await openPage("Settings");
    // The startup destination is the workspace reading context, which is not
    // a write destination; the trigger falls back to showing Global.
    await driver.frame("cold-settings-entry", ["Scope: Global ▾"]);
    await chooseScope("Project");
    await driver.frame("cold-project-scope", ["Scope: Project ▾"]);
    // A click only focuses the category row — selection highlighting moves
    // but the section does not open. Enter commits the category through
    // onSelect, matching the keyboard-driven settings tests.
    await clickVisibleLast("Collections");
    await driver.key("\r");
    await driver.frame("cold-project-collections", ["New Collection"]);
    await driver.key("\x1b");
    await driver.frame("cold-categories-return", ["Config Sources"]);
    // The lowest Sources-bearing row that is not "Config Sources" is the
    // Sources category row; exact padding is not part of the contract.
    {
      const rows = driver.text().split("\n");
      let sourceRow = -1;
      for (let index = rows.length - 1; index >= 0; index--)
        if (rows[index].includes("Sources") && !rows[index].includes("Config")) {
          sourceRow = index;
          break;
        }
      assert(sourceRow >= 0, "Settings Sources category row is absent");
      await driver.click("Sources", sourceRow + 1);
    }
    await driver.key("\r");
    await driver.frame("cold-project-sources", ["Add Source"]);
    // Command buttons execute on the click itself; Enter afterwards would
    // land inside the freshly opened draft dialog.
    await clickVisible("Add Source");
    await driver.frame("cold-source-draft", ["Address", "Source ID", "Cancel"]);
    await escape();
    await driver.frame("cold-source-cancelled", ["Add Source"]);
    assert((await readFile(path, "utf8")) === before, "Cold Source draft mutated Config");
    return;
  }
  if (mode === "reader") {
    await activateAllSkills();
    // SKILL.md is never a visible label: the Content tab renders the
    // document itself, and the frontmatter description stays collapsed until
    // toggled. The stable tokens are the browser row, the reader identity
    // and its real Content/Resources tabs.
    await driver.frame("installed-direct-reader", [
      "Skills (1)",
      "fixture",
      "Fixture",
      "Content",
      "Resources",
      "Fixture opening guide.",
    ]);
    await responsive("installed", ["fixture"]);
    const fixtureRow = driver
      .text()
      .split("\n")
      .findIndex((line) => /\bfixture\s+\S/.test(line.split("││", 1)[0]!));
    assert(fixtureRow >= 0, "Installed fixture row is absent");
    await driver.click("fixture", fixtureRow + 1);
    await driver.key("\r");
    // Focused reading shows the scroll-mode footer hint, which is the real
    // ↑↓ scroll text emitted by keyboard guidance for the focused reader
    // scrollbox; the identity and the Content tab stay visible alongside it.
    await driver.frame("reader-focused", ["Fixture", "Content", "↑↓ scroll"]);
    // Real reading: the focused scrollbox scrolls under arrow keys, exactly
    // the interaction the reader scroll tests assert through scrollTop. The
    // initial viewport is forty lines tall, so scrolling is verified inside
    // a short viewport where a line step can actually move content off it;
    // the document's unique ordered lines make the change observable as
    // text, never as a fixed delay.
    await driver.frame("reader-content-top", ["Fixture opening guide.", "Reading line 1."]);
    await driver.resize(80, 24);
    await driver.frame("reader-short-viewport", ["Reading line 1.", "↑↓ scroll"]);
    for (let count = 0; count < 30; count++) await driver.key("\x1b[B");
    await driver.frame("reader-scrolled", ["↑↓ scroll"]);
    assert(
      !driver.text().includes("Reading line 1."),
      "Reader viewport did not scroll past the opening lines",
    );
    // The breadcrumb carries the exact identity fixture-source/fixture in
    // small caps; the pane title is lowercase, so the identity check is the
    // breadcrumb, which is strictly stronger than the Skill name. Reading
    // line 30 sits inside the observed mid-scroll viewport and strengthens
    // the evidence that the document actually moved.
    assert(
      driver.text().includes("fixture-source/fixture") &&
        driver.text().includes("Reading line 30."),
      `Reader identity disappeared while scrolling\n${driver.text()}`,
    );
    // Home returns the scrollbox to the document top; the reader persists
    // its scroll position across surfaces, so leaving it at zero keeps the
    // later width checkpoints independent of viewport size.
    await driver.key("\x1b[H");
    await driver.frame("reader-scrolled-back", ["Reading line 1.", "↑↓ scroll"]);
    for (const [width, height] of [
      [144, 40],
      [100, 24],
      [80, 24],
      [43, 13],
      [120, 40],
    ] as const) {
      await driver.resize(width, height);
      // The reader keeps its identity, its Content tab and the scroll-mode
      // footer at every width. The fixture row itself is only visible when
      // the browser pane shares the screen, which medium and narrow widths
      // do not guarantee, so it is not part of the resize contract.
      await driver.frame("direct-reader-resize", ["Fixture", "Content", "↑↓ scroll"]);
    }
    if (mode === "reader") {
      const config = join(outputRoot, "fixture-project", "skctl.jsonc");
      const before = await readFile(config, "utf8");
      // Check updates exists only on the wide reader action row, so this wait proves the wide repaint happened — a deadline-bearing frame, never a blind sleep.
      // The click below targets More… on the same row as reader-only Check updates, never the browser header's More… button.
      await driver.frame("wide-reader-action-row-restored", ["Check updates", "More…"]);
      {
        const rows = driver.text().split("\n");
        const actionRow = rows.findIndex(
          (line) => line.includes("Check updates") && line.includes("More…"),
        );
        assert(actionRow >= 0, "Reader action row with Check updates is absent");
        await driver.click("More…", actionRow + 1);
      }
      await driver.frame("reader-more-menu", ["Installation details"]);
      await driver.key("\r");
      await driver.frame("reader-installation-details", ["Installation details", "fixture-source"]);
      await escape();
      // Closing Installation details returns focus to the reader More…
      // command, not the scrollbox — the observed footer is its Enter hint
      // and the body is back on screen. The real keyboard path back into
      // the content is down onto the reader tabs (the More… owner's only
      // downward move) and down again, which activates the current tab and
      // focuses its content scrollbox; only then is the scroll-mode footer
      // the true state.
      await driver.frame("reader-details-closed", ["Fixture opening guide.", "Content", "More…"]);
      await driver.key("\x1b[B");
      await driver.key("\x1b[B");
      await driver.frame("reader-content-refocused", ["Fixture", "Content", "↑↓ scroll"]);
      assert((await readFile(config, "utf8")) === before, "Details browsing mutated Config");
    }
    await escape();
    await driver.frame("installed-return", ["fixture", "Enter read"]);
    if (mode === "reader") {
      const config = join(outputRoot, "fixture-project", "skctl.jsonc");
      const before = await readFile(config, "utf8");
      for (const [width, height] of [
        [100, 24],
        [80, 24],
        [43, 13],
      ] as const) {
        await driver.resize(width, height);
        // The Collection filter opens from the Skills pane More… menu and
        // overlays the list; checking the child Collection's reference-only
        // membership narrows the browser to its exact members.
        await driver.frame("compact-skills-entry", ["fixture"]);
        // The click opens the menu with focus on its first enabled item.
        // Install Skills… is the first item and Collections is the second —
        // the caption also names the Collections page, so the menu is driven
        // by keys, never by clicking an ambiguous label.
        await clickVisible("More…");
        await driver.frame("compact-more-menu", ["Install Skills…", "Collections"]);
        await driver.key("\x1b[B");
        await driver.key("\r");
        await driver.frame("compact-collection-tree", ["fixture-collection"]);
        await driver.click("fixture-collection");
        await driver.key("\x1b[C");
        await driver.key("\x1b[B");
        await driver.frame("compact-collection-reference", ["child"]);
        await driver.key("\r");
        await driver.frame("compact-empty-skills", ["No matching Skills"]);
        // The child Collection holds no direct members in this fixture, so
        // its filter is empty. Reapplying the parent — the fixture's exact
        // owning Collection — restores exactly the installed Skill, the path
        // verified by the compact collection tests.
        await clickVisible("More…");
        await driver.key("\x1b[B");
        await driver.key("\r");
        await driver.frame("compact-reference-restored", ["child", "fixture-collection"]);
        await driver.key("\x1b[A");
        await driver.key("\r");
        await driver.frame("compact-filtered-return", ["fixture"]);
        await driver.key("\r");
        await driver.frame("compact-filtered-read", ["Fixture", "Reading line 1.", "↑↓ scroll"]);
        await escape();
        await driver.frame("compact-filtered-back", ["fixture", "Enter read"]);
      }
      await driver.resize(120, 40);
      assert(
        (await readFile(config, "utf8")) === before,
        "Collection browsing or installed reading mutated Config",
      );
    }
    return;
  }
}

export async function runPackagedSmoke(options: SmokeOptions): Promise<void> {
  let commandIndex = 0;
  const before = await lstat(options.outputRoot).catch(() => undefined);
  if (before !== undefined)
    assert(
      before.isDirectory() && (await readdir(options.outputRoot)).length === 0,
      "--output-root must be fresh and empty",
    );
  else await mkdir(options.outputRoot, { recursive: true });
  const project = join(options.outputRoot, "fixture-project");
  const install = join(options.outputRoot, "installed");
  await mkdir(install);
  const cli = join(install, process.platform === "win32" ? "skctl.exe" : "skctl");
  await copyFile(options.artifact, cli);
  await chmod(cli, 0o755);
  const command = async (args: readonly string[]) => {
    const argv = [cli, "--project", project, ...args];
    const child = Bun.spawn(argv, {
      cwd: project,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: isolatedEnvironment(options.outputRoot),
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (options.evidenceDir) {
      await mkdir(join(options.evidenceDir, "commands"), { recursive: true });
      await writeFile(
        join(
          options.evidenceDir,
          "commands",
          `${++commandIndex}-${args.slice(0, 3).join("-")}.txt`,
        ),
        `${JSON.stringify(argv)}\nexitCode: ${exitCode}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    return { exitCode, stdout, stderr };
  };
  const success = async (args: readonly string[]) => {
    const result = await command(args);
    assert(
      result.exitCode === 0 && result.stderr.length === 0,
      `${args.join(" ")} failed (${result.exitCode})\n${result.stdout}${result.stderr}`,
    );
    return result;
  };
  const check = async (index: number, run: () => Promise<void>) => {
    await run();
    process.stdout.write(`Packaged check ${packagedChecks[index]!.name}: PASS\n`);
  };
  try {
    await check(0, async () => {
      const artifact = await stat(options.artifact);
      assert(
        artifact.isFile() && basename(options.artifact) === expectedArtifactName(),
        "Artifact target name or type differs",
      );
      if (process.platform !== "win32")
        assert((artifact.mode & 0o111) !== 0, "Artifact is not executable");
      assert((await readFile(options.artifact)).length > 0, "Artifact is empty");
      assert(
        (await stat(options.tuiArtifact)).isFile() &&
          (await readFile(options.tuiArtifact)).length > 0,
        "TUI artifact is absent or empty",
      );
    });
    const sourceRoot = join(options.outputRoot, "fixture-source-root");
    const skill = join(sourceRoot, "fixture");
    // The document is deliberately taller than any checkpoint viewport: the
    // reader journeys assert real content and scroll reading, which needs
    // enough lines for the viewport to change under arrow scrolling. List
    // items keep every line on its own rendered row; plain consecutive
    // markdown lines would merge into one wrapped paragraph.
    const skillBytes =
      "---\nname: fixture\ndescription: Fixture skill\n---\n# Fixture\n\nFixture opening guide.\n\n" +
      Array.from({ length: 40 }, (_, index) => `- Reading line ${index + 1}.`).join("\n") +
      "\n\nReading final line.\n";
    const marker = "packaged-run-marker";
    await mkdir(join(skill, "assets"), { recursive: true });
    await mkdir(project);
    await writeFile(
      join(project, "skctl.jsonc"),
      '{"collections":{"fixture-collection":{"members":{}}}}\n',
    );
    await writeFile(join(skill, "SKILL.md"), skillBytes);
    await writeFile(
      join(skill, "run.ts"),
      `console.log(process.cwd()); console.log("${marker}"); process.exit(7);\n`,
    );
    const payload = new Uint8Array([0, 255, 1, 2]);
    await writeFile(join(skill, "assets", "payload.bin"), payload);
    await success([]);
    const explicitNonTTY = await command(["tui"]);
    assert(
      explicitNonTTY.exitCode === 1 && explicitNonTTY.stderr.includes("interactive"),
      "Explicit UI must require a terminal",
    );
    await tui(
      cli,
      options.outputRoot,
      "cold",
      options.evidenceDir,
      [],
      true,
      "cold-cli-default-missing",
    );
    await tui(
      cli,
      options.outputRoot,
      "cold",
      options.evidenceDir,
      ["tui"],
      true,
      "cold-cli-tui-missing",
    );
    const installedTui = join(install, process.platform === "win32" ? "sktui.exe" : "sktui");
    await copyFile(options.tuiArtifact, installedTui);
    await chmod(installedTui, 0o755);
    const help = Bun.spawn([installedTui, "--help"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [helpCode, helpText] = await Promise.all([help.exited, new Response(help.stdout).text()]);
    assert(
      helpCode === 0 && helpText.includes("Usage: sktui"),
      "Standalone help failed without a terminal",
    );
    await tui(
      installedTui,
      options.outputRoot,
      "cold",
      options.evidenceDir,
      ["--project", project],
      false,
      "cold-standalone-project",
    );
    await check(6, async () => {
      await tui(
        cli,
        options.outputRoot,
        "cold",
        options.evidenceDir,
        [],
        false,
        "cold-cli-default",
      );
      await tui(
        cli,
        options.outputRoot,
        "cold",
        options.evidenceDir,
        ["tui"],
        false,
        "cold-cli-tui",
      );
      await tui(
        cli,
        options.outputRoot,
        "cold",
        options.evidenceDir,
        ["--project", project, "tui"],
        false,
        "cold-cli-project-command-order",
      );
      await tui(
        cli,
        options.outputRoot,
        "cold",
        options.evidenceDir,
        ["tui", "--project", project],
        false,
        "cold-cli-command-project-order",
      );
      if (process.platform !== "win32")
        await nativeTerminal(
          cli,
          project,
          isolatedEnvironment(options.outputRoot),
          options.evidenceDir ?? options.outputRoot,
          "launcher-sigterm",
          async (driver) => {
            await driver.frame("startup", ["Skills", "Add your first Source"]);
          },
          ["tui"],
          "SIGTERM",
        );
    });
    await check(1, async () => {
      for (const args of [
        ["source", "register", "local", "fixture-source", sourceRoot, "--level", "project"],
        ["source", "discover", "fixture-source"],
        ["install", "fixture-source", "fixture"],
      ])
        await success(args);
    });
    await check(2, async () => {
      for (const args of [
        [
          "collection",
          "member",
          "add",
          "fixture-collection",
          "fixture",
          "fixture-source",
          "fixture",
        ],
        ["collection", "create", "child", "--scope", "project"],
        [
          "collection",
          "reference",
          "add",
          "fixture-collection",
          "child",
          "child",
          "Reference child",
          "--scope",
          "project",
        ],
        ["use", "set", "fixture-collection"],
      ])
        await success(args);
      const root = await success(["agent", "browse"]);
      assert(
        root.stdout.includes('<managed_skill_catalog scope="root">') &&
          root.stdout.includes("<id>fixture-collection</id>"),
        "Agent root browse differs",
      );
      const collection = await success(["agent", "browse", "fixture-collection"]);
      assert(
        collection.stdout.includes(
          '<managed_skill_catalog scope="collection" id="fixture-collection">',
        ) && collection.stdout.includes("<selector>fixture-collection:fixture</selector>"),
        "Agent Collection browse differs",
      );
      const load = await success(["agent", "load", "fixture-collection:fixture"]);
      assert(load.stdout === skillBytes, "Agent load bytes differ");
      const read = await success(["agent", "read", "fixture-collection:fixture", "run.ts"]);
      assert(read.stdout.includes(marker), "Agent read bytes differ");
    });
    await check(3, async () => {
      const run = await command([
        "agent",
        "run",
        "fixture-collection:fixture",
        "--",
        process.execPath,
        "run.ts",
        marker,
      ]);
      const runRoot = relative(
        join(options.outputRoot, "state", "runs"),
        run.stdout.split("\n")[0]!.trim(),
      );
      assert(
        /^[^/\\]+[/\\]root$/.test(runRoot) &&
          run.stdout.includes(marker) &&
          run.exitCode === 7 &&
          !run.stdout.includes('"exitCode"'),
        "Agent run did not preserve its owned cwd, marker or child status",
      );
    });
    await check(4, async () => {
      const output = join(options.outputRoot, "download.bin");
      const args = [
        "agent",
        "download",
        "fixture-collection:fixture",
        "assets/payload.bin",
        "--output",
      ];
      const downloaded = await success([...args, output]);
      assert(
        JSON.parse(downloaded.stdout).output === output &&
          Buffer.compare(await readFile(output), payload) === 0,
        "Agent download bytes differ",
      );
      const hardLink = join(options.outputRoot, "download-hard-link.bin");
      await link(output, hardLink);
      const outputLink = join(options.outputRoot, "download-link.bin");
      await symlink(hardLink, outputLink);
      const rejected = await command([...args, outputLink]);
      assert(
        rejected.exitCode === 1 && (await lstat(outputLink)).isSymbolicLink(),
        "Download replaced an existing symlink",
      );
      const replacement = new Uint8Array([3, 4, 5, 6]);
      await writeFile(join(skill, "assets", "payload.bin"), replacement);
      const handle = await open(output, "r");
      try {
        const forced = await success([...args, output, "--force"]);
        assert(
          JSON.parse(forced.stdout).output === output,
          "Forced download failed with an open destination",
        );
      } finally {
        await handle.close();
      }
      assert(
        Buffer.compare(await readFile(output), replacement) === 0,
        "Forced download did not publish replacement bytes",
      );
      assert(
        Buffer.compare(await readFile(hardLink), payload) === 0,
        "Forced download did not atomically replace the hard-linked destination",
      );
      await chmod(output, 0o600);
    });
    await check(5, async () => {
      process.stdout.write(
        "Packaged scope: startup scope/empty-library frame; cold Workspace-to-Project scope switching, empty Collections and Sources pages, Add Source draft cancellation with unchanged Config; direct selected-Skill Reader with Installation details and resize at 144x40, 100x24, 80x24, 43x13 and 120x40; compact Collection filter expand/empty/return at 100/80/43 columns; unchanged Config throughout and terminal restoration. Human usability remains pending.\n",
      );
      await tui(installedTui, options.outputRoot, "reader", options.evidenceDir, [
        "--project",
        project,
      ]);
    });
  } finally {
    await rm(options.outputRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const options = parseSmokeOptions(process.argv.slice(2));
  if (options.buildForEvidence && options.evidenceDir && options.manifest) {
    const built = await buildEvidence(
      options.evidenceDir,
      options.manifest,
      expectedArtifactName(),
    );
    let failure: unknown;
    try {
      await runPackagedSmoke({
        ...options,
        artifact: built.artifact,
        tuiArtifact: built.tuiArtifact,
      });
    } catch (error) {
      failure = error;
    }
    await writeEvidenceReport(options.evidenceDir, built.binarySha256, failure);
    if (failure) throw failure;
  } else await runPackagedSmoke(options);
}
