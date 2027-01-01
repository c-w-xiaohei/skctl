import { Cause, Effect, Exit, Schema } from "effect";
import { runProcess } from "../../../runtime/process";
import { InvalidArgument } from "../../../errors";
import { gitObjectIdSchema as oid } from "../../schema";
import {
  GitHubUnavailable,
  PinnedCommitUnavailable,
  ProviderIntegrityFailed,
  ProviderUnavailable,
} from "../../errors";
import { GitObjects } from "./objects";
import { singleFailure, sourceNetworkError, sourceChildEnv, type SourceOperation } from "./network";
import type { TreeEntry } from "isomorphic-git";
import { Octokit } from "@octokit/rest";
import { RequestError } from "@octokit/request-error";

const integrity = (message: string) => new ProviderIntegrityFailed({ message });

const objectResponse = Schema.Struct({ sha: oid, type: Schema.String });
const commitResponse = Schema.Struct({
  sha: oid,
  commit: Schema.Struct({ tree: Schema.Struct({ sha: oid }) }),
});
const treeResponse = Schema.Struct({
  sha: oid,
  truncated: Schema.Boolean,
  tree: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      mode: Schema.Literals(["040000", "100644", "100755", "120000", "160000"]),
      type: Schema.String,
      sha: oid,
      size: Schema.optionalKey(Schema.Natural),
    }),
  ),
});
const blobResponse = Schema.Struct({
  sha: oid,
  encoding: Schema.Literal("base64"),
  content: Schema.String,
  size: Schema.Natural,
});
const refResponse = Schema.Struct({ object: objectResponse });
const metaResponse = Schema.Struct({ installed_version: Schema.String });

/**
 * TLS/certificate category detection happens privately inside this boundary:
 * only the error object's own message/cause chain is inspected, the fixed
 * label "GitHub TLS handshake" is all that crosses it. Raw messages, hosts
 * and credentials never enter the public error.
 */
const isTlsFailure = (error: unknown): boolean => {
  if (typeof error === "string") return /certificate|cert|TLS/iu.test(error);
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const message = "message" in current ? current.message : undefined;
    if (typeof message === "string" && /certificate|cert|TLS/iu.test(message)) return true;
    if (!("cause" in current)) return false;
    current = current.cause;
  }
  return false;
};

export class GitHubTransfer {
  private constructor(
    private readonly base: string,
    private readonly repository: string,
    private readonly objects: GitObjects,
    private readonly operation: SourceOperation,
    private readonly token?: string,
  ) {}

  static create(
    origin: string,
    objects: GitObjects,
    operation: SourceOperation,
    override?: string,
  ) {
    return Effect.gen(function* () {
      const url = new URL(origin);
      const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.pathname);
      if (!match?.[1] || !match[2]) return undefined;
      const repository = `${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}`;
      if (operation.proxy !== undefined && !Bun.semver.satisfies(Bun.version, ">=1.4.3"))
        return yield* new ProviderUnavailable({
          message: "Explicit source proxy requires Bun 1.4.3 or newer",
        });
      const enterprise = url.hostname !== "github.com" && !override;
      let token =
        override || enterprise
          ? undefined
          : [process.env.GITHUB_TOKEN, process.env.GH_TOKEN].find((value) => value?.trim());
      if (!token && !override) {
        // A missing gh binary (ENOENT spawn) means no token; cleanup failure
        // is re-labelled with its code preserved, other process failures are
        // transport failures exactly like the legacy catch.
        const outcome = yield* Effect.exit(
          runProcess({
            cmd: ["gh", "auth", "token", "--hostname", url.hostname],
            env: sourceChildEnv(operation),
          }),
        );
        if (Exit.isFailure(outcome)) {
          const failure = singleFailure(outcome.cause);
          if (failure?._tag !== "SPAWN_FAILED" || failure.code !== "ENOENT")
            return yield* Effect.failCause(
              Cause.map(outcome.cause, (error) =>
                error._tag === "CLEANUP_FAILED"
                  ? sourceNetworkError(operation, "GitHub credential pipe drain failed", error._tag)
                  : sourceNetworkError(operation, "GitHub credentials startup/execution"),
              ),
            );
        } else {
          if (outcome.value.status === 0) token = outcome.value.stdout.toString().trim();
          else if (outcome.value.status > 1)
            return yield* sourceNetworkError(operation, "GitHub credentials");
        }
      }
      if (enterprise && !token) return undefined;
      const transfer = new GitHubTransfer(
        override?.replace(/\/$/, "") ??
          (enterprise ? `https://${url.host}/api/v3` : "https://api.github.com"),
        repository,
        objects,
        operation,
        token,
      );
      if (enterprise) {
        const probe = yield* Effect.exit(transfer.request("/meta", metaResponse));
        if (probe._tag === "Failure") {
          const failure = singleFailure(probe.cause);
          // Absent enterprise endpoints and unavailable providers mean no
          // GitHub transfer; everything else propagates untouched.
          if (failure instanceof GitHubUnavailable || failure?._tag === "SOURCE_NOT_FOUND")
            return undefined;
          return yield* Effect.failCause(probe.cause);
        }
      }
      return transfer;
    });
  }

  private client(signal: AbortSignal) {
    const operation = this.operation;
    const log = { debug() {}, info() {}, warn() {}, error() {} };
    const proxied = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetch(input, {
        ...init,
        signal:
          requestSignal && requestSignal !== signal
            ? AbortSignal.any([signal, requestSignal])
            : signal,
        ...(operation.proxy === undefined
          ? {}
          : { proxy: { url: operation.proxy, respectNoProxy: false } }),
      });
    };
    return new Octokit({
      baseUrl: this.base,
      auth: this.token,
      log,
      request: {
        log,
        signal,
        redirect: "error",
        fetch: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const response = await proxied(input, init);
          // Octokit suppresses body-read exceptions. Consume before its parser so
          // a broken body remains a transport failure rather than malformed data.
          const bytes = await response.arrayBuffer();
          return new Response([204, 205, 304].includes(response.status) ? null : bytes, {
            status: response.status,
            headers: response.headers,
          });
        },
      },
    });
  }

  private request<A>(path: string, schema: Schema.ConstraintDecoder<A>) {
    return Effect.gen({ self: this }, function* () {
      const value = yield* Effect.callback<unknown, unknown>((resume, signal) => {
        const done = this.client(signal)
          .request(`GET ${path === "/meta" ? path : `/repos/${this.repository}${path}`}`)
          .then(
            ({ data }) => resume(Effect.succeed(data)),
            (error) => resume(Effect.fail(error)),
          );
        // Effect aborts the signal before this finalizer. Wait for Octokit and
        // its body reader to settle before releasing the repository permit.
        return Effect.promise(() => done);
      }).pipe(
        Effect.mapError((error) => {
          // A transport exception can also carry status 500. Only real HTTP
          // responses authorize fallback; never expose Octokit's request/error object.
          const status = error instanceof RequestError && error.response ? error.status : 0;
          if (
            status === 429 ||
            status >= 500 ||
            (status === 403 && error instanceof RequestError && /rate.limit/i.test(error.message))
          )
            return new GitHubUnavailable({ message: `GitHub HTTP ${status}` });
          const phase =
            !status && isTlsFailure(error)
              ? "GitHub TLS handshake"
              : `GitHub response${status ? ` HTTP ${status}` : " body/transport"}`;
          return sourceNetworkError(
            this.operation,
            phase,
            [401, 403].includes(status)
              ? "PROVIDER_AUTH_FAILED"
              : status === 404
                ? "SOURCE_NOT_FOUND"
                : "PROVIDER_UNAVAILABLE",
          );
        }),
      );
      return yield* Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.mapError(() => integrity("GitHub response is malformed")),
      );
    });
  }

  resolve(ref: string) {
    return Effect.gen({ self: this }, function* () {
      if (!ref || ref.includes("\0") || /[\r\n]/.test(ref) || ref.startsWith("-"))
        return yield* new InvalidArgument({ message: "Invalid Git ref" });
      if (ref === "HEAD") return (yield* this.request("/commits/HEAD", commitResponse)).sha;
      const names = ref.startsWith("refs/") ? [ref.slice(5)] : [`heads/${ref}`, `tags/${ref}`];
      const found: { readonly sha: string; readonly type: string }[] = [];
      for (const name of names) {
        const outcome = yield* Effect.exit(
          this.request(
            `/git/ref/${name.split("/").map(encodeURIComponent).join("/")}`,
            refResponse,
          ),
        );
        if (outcome._tag === "Success") found.push(outcome.value.object);
        else {
          const failure = singleFailure(outcome.cause);
          if (failure?._tag !== "SOURCE_NOT_FOUND") return yield* Effect.failCause(outcome.cause);
        }
      }
      let [target] = found;
      if (!target || found.length !== 1)
        return yield* new PinnedCommitUnavailable({
          message: found.length ? "Ambiguous branch/tag" : "Ref unavailable",
        });
      for (let depth = 0; target.type === "tag" && depth < 16; depth++)
        target = (yield* this.request(`/git/tags/${target.sha}`, refResponse)).object;
      if (target.type !== "commit") return yield* integrity("Ref does not resolve to a commit");
      return target.sha;
    });
  }

  metadata(commit: string) {
    return Effect.gen({ self: this }, function* () {
      const info = yield* this.request(`/commits/${commit}`, commitResponse);
      const tree = info.commit.tree.sha;
      if (info.sha !== commit) return yield* integrity("GitHub commit identity mismatch");
      const warm = yield* Effect.exit(this.objects.verifyTree(tree));
      if (warm._tag === "Success") return tree;
      if (!(singleFailure(warm.cause) instanceof ProviderIntegrityFailed))
        return yield* Effect.failCause(warm.cause);
      const response = yield* this.request(`/git/trees/${tree}?recursive=1`, treeResponse);
      if (response.sha !== tree) return yield* integrity("GitHub tree identity mismatch");
      if (response.truncated)
        return yield* new GitHubUnavailable({ message: "GitHub recursive tree was truncated" });
      const groups = new Map<string, TreeEntry[]>([["", []]]);
      const ids = new Map<string, string>([["", tree]]);
      const paths = new Set<string>();
      for (const item of response.tree) {
        if (
          !item.path ||
          item.path.split("/").some((part) => !part || part === "." || part === "..") ||
          item.path.includes("\0") ||
          paths.has(item.path)
        )
          return yield* integrity("Malformed GitHub tree entry");
        paths.add(item.path);
        if (item.type === "blob" && item.size !== undefined)
          this.objects.noteBlobSize(item.sha, item.size);
        const split = item.path.lastIndexOf("/"),
          parent = split < 0 ? "" : item.path.slice(0, split);
        const mode = item.mode;
        const expectedType = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
        if (item.type !== expectedType) return yield* integrity("Unsupported GitHub tree mode");
        const list = groups.get(parent) ?? [];
        list.push({ path: item.path.slice(split + 1), oid: item.sha, mode, type: expectedType });
        groups.set(parent, list);
        if (mode === "040000") {
          ids.set(item.path, item.sha);
          if (!groups.has(item.path)) groups.set(item.path, []);
        }
      }
      for (const [path, entries] of groups) {
        const id = ids.get(path);
        if (!id) return yield* integrity("GitHub tree has missing parents");
        yield* this.objects.writeTree(entries, id);
      }
      return tree;
    });
  }

  blobs(ids: readonly string[]) {
    return Effect.gen({ self: this }, function* () {
      for (const id of ids) {
        const result = yield* this.request(`/git/blobs/${id}`, blobResponse);
        if (result.sha !== id) return yield* integrity("Malformed GitHub blob");
        const text = result.content.replace(/\n/g, "");
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text))
          return yield* integrity("Invalid GitHub blob encoding");
        const bytes = Buffer.from(text, "base64");
        if (bytes.length !== result.size) return yield* integrity("GitHub blob size mismatch");
        yield* this.objects.writeBlob(bytes, id);
      }
    });
  }
}
