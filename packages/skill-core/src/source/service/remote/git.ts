import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { runProcess } from "../../../runtime/process";
import { InvalidArgument } from "../../../errors";
import { GitObjects, isOid } from "./objects";
import {
  sourceChildEnv,
  sourceNetworkError,
  sourceProxyConfigArgs,
  type SourceOperation,
  type TransportActivity,
} from "./network";

export class GitTransfer {
  private readonly url: string;
  private proxyArgs?: readonly string[];
  constructor(
    url: string,
    private readonly objects: GitObjects,
    private readonly operation: SourceOperation,
    private readonly activity?: TransportActivity,
  ) {
    this.url = isAbsolute(url) ? pathToFileURL(url).href : url;
  }

  /**
   * Instance-scoped memo: all commands of one transfer are serialized by the
   * repository transfer semaphore, so the plain lazy field is race-free.
   */
  private proxyConfiguration() {
    return Effect.gen({ self: this }, function* () {
      if (this.proxyArgs) return this.proxyArgs;
      if (this.operation.proxy === undefined || !/^https?:/i.test(this.url)) return [];
      const result = yield* runProcess({
        cmd: [
          "git",
          "config",
          "--null",
          "--name-only",
          "--get-regexp",
          "^(http(\\..*)?|remote\\..*)\\.proxy$",
        ],
        cwd: tmpdir(),
        env: sourceChildEnv(this.operation),
      });
      if (result.status > 1)
        return yield* sourceNetworkError(this.operation, "Git proxy configuration");
      this.proxyArgs = sourceProxyConfigArgs(
        this.operation,
        this.url,
        result.stdout.toString().split("\0").filter(Boolean),
      );
      return this.proxyArgs;
    });
  }

  private command(args: readonly string[], input?: Uint8Array, local = true) {
    // One network command's attribution spans its proxy discovery and the
    // transport subprocess, exactly the window where the legacy abort checks
    // named `Git ${args[0]}`. After a clean exit the session is doing local
    // work again; an interrupted exit keeps the label for the deadline that
    // caused it.
    const attributed = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      this.activity ? this.activity.track(`Git ${args[0]}`)(effect) : effect;
    return attributed(
      Effect.gen({ self: this }, function* () {
        const env = {
          ...sourceChildEnv(this.operation),
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        };
        const proxyArgs = yield* this.proxyConfiguration();
        // Typed process failures are transport failures at this boundary:
        // CLEANUP_FAILED keeps its code with a sanitized relabel, spawn/output
        // failures degrade to PROVIDER_UNAVAILABLE exactly like the old catch.
        // Fiber interruption is not a typed failure, so cancellation passes through.
        const result = yield* runProcess({
          cmd: [
            "git",
            "-c",
            "core.askPass=true",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            `remote.skctl.url=${this.url}`,
            "-c",
            "remote.skctl.promisor=true",
            "-c",
            "remote.skctl.partialclonefilter=blob:none",
            ...proxyArgs,
            ...(local ? [`--git-dir=${this.objects.directory}`] : []),
            ...args,
          ],
          cwd: tmpdir(),
          env,
          input,
        }).pipe(
          Effect.mapError((error) =>
            error._tag === "CLEANUP_FAILED"
              ? sourceNetworkError(this.operation, "Git pipe drain failed", "CLEANUP_FAILED")
              : sourceNetworkError(this.operation, `Git ${args[0]}`),
          ),
        );
        if (result.status) {
          const reason = result.stderr.toString();
          const code = /authentication|could not read username|HTTP.*(?:401|403)/i.test(reason)
            ? "PROVIDER_AUTH_FAILED"
            : /not our ref|unadvertised|couldn't find remote ref|bad object/i.test(reason)
              ? "PINNED_COMMIT_UNAVAILABLE"
              : "PROVIDER_UNAVAILABLE";
          return yield* sourceNetworkError(this.operation, `Git ${args[0]}`, code);
        }
        return result.stdout;
      }),
    );
  }

  resolve(ref: string) {
    return Effect.gen({ self: this }, function* () {
      if (!ref || ref.includes("\0") || /[\r\n]/.test(ref) || ref.startsWith("-"))
        return yield* new InvalidArgument({ message: "Invalid Git ref" });
      const names =
        ref === "HEAD" || ref.startsWith("refs/")
          ? [ref]
          : [`refs/heads/${ref}`, `refs/tags/${ref}`];
      const output = yield* this.command(
        ["ls-remote", this.url, ...names.flatMap((name) => [name, `${name}^{}`])],
        undefined,
        false,
      );
      const advertised = new Map<string, string>();
      for (const line of output.toString().trim().split("\n").filter(Boolean)) {
        const [id, name] = line.split(/\s+/);
        if (!id || !name)
          return yield* sourceNetworkError(this.operation, "Git ref", "PROVIDER_INTEGRITY_FAILED");
        advertised.set(name, id);
      }
      const matched = names.filter((name) => advertised.has(name));
      const [name] = matched;
      if (!name || matched.length !== 1)
        return yield* sourceNetworkError(this.operation, "Git ref", "PINNED_COMMIT_UNAVAILABLE");
      const commit = advertised.get(`${name}^{}`) ?? advertised.get(name);
      if (!commit || !isOid(commit))
        return yield* sourceNetworkError(this.operation, "Git ref", "PROVIDER_INTEGRITY_FAILED");
      return commit;
    });
  }

  metadata(commit: string) {
    return Effect.gen({ self: this }, function* () {
      if (!isOid(commit)) return yield* new InvalidArgument({ message: "Expected exact commit" });
      // An indexed commit can survive a missing tree; force a filtered repair rather
      // than letting negotiation treat that commit as proof of a complete closure.
      yield* this.objects.fetch(
        [],
        Effect.gen({ self: this }, function* () {
          const header = yield* this.objects.inventory();
          yield* this.command([
            "fetch",
            ...(header.has(commit) ? ["--refetch"] : []),
            "--no-tags",
            "--depth=1",
            "--filter=blob:none",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--no-write-commit-graph",
            "skctl",
            commit,
          ]);
        }),
      );
      return yield* this.objects.commitTree(commit);
    });
  }

  blobs(ids: readonly string[]) {
    return Effect.gen({ self: this }, function* () {
      if (!ids.length) return;
      if (ids.some((id) => !isOid(id)))
        return yield* new InvalidArgument({ message: "Invalid blob identity" });
      yield* this.objects.fetch(
        ids,
        this.command(
          [
            "-c",
            "fetch.negotiationAlgorithm=noop",
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--filter=blob:none",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--stdin",
            "skctl",
          ],
          Buffer.from([...new Set(ids)].join("\n") + "\n"),
        ),
      );
    });
  }
}
