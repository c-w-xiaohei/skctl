import { Effect } from "effect";
import type { RegisterSourceRequest } from "../source/domain.schema";
import { parseQualifiedName } from "../collection/names";
import { InvalidArgument } from "../errors";
import { validateSourceRoot } from "./document";
import { writeConfig, type ConfigEdit } from "./write";
import { ConfigConflict } from "./errors";

const register = (request: RegisterSourceRequest, key: "sources" | "configSources") =>
  writeConfig(request.level, (edit: ConfigEdit) =>
    Effect.gen(function* () {
      yield* parseQualifiedName(request.id);
      if (edit.immutableContributions.has(request.id))
        return yield* new InvalidArgument({
          message: "Config Source contributions are immutable",
        });
      if (edit.document()[key]?.[request.id])
        return yield* new ConfigConflict({
          message: "Source bindings are immutable; remove and register a new Source ID",
        });
      yield* validateSourceRoot(request.binding.root ?? "");
      edit.set([key, request.id], { ...request.binding, root: request.binding.root ?? "" });
      return {};
    }),
  );

export const registerSource = (request: RegisterSourceRequest) => register(request, "sources");

export const registerConfigSource = (request: RegisterSourceRequest) =>
  register(request, "configSources");
