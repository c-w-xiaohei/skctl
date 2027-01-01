import { Effect } from "effect";
import { ProviderUnavailable } from "./errors";
import type { DiscoveryObservation } from "./domain.schema";
import type { OperationResult } from "../shared";
import { captureInstalled, revalidateInstalled, sourceContext } from "../installed/context";
import { discoverSource } from "./service";

export const discoverSkills = Effect.fnUntraced(function* (request: { readonly source: string }) {
  const captured = yield* captureInstalled(request.source);
  const result = yield* discoverSource(sourceContext(captured));
  yield* revalidateInstalled(captured);
  if (result.version?.refreshError)
    return yield* new ProviderUnavailable({ message: result.version.refreshError });
  const observation: OperationResult<DiscoveryObservation> = {
    value: {
      source: request.source,
      kind: captured.binding.kind,
      exactRevision: result.version?.commit,
      candidates: result.candidates,
    },
    diagnostics: [...captured.diagnostics, ...result.diagnostics],
  };
  return observation;
});
