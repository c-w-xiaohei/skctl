import * as BunServices from "@effect/platform-bun/BunServices";
import { Layer } from "effect";
import { environmentLayer, type CoreEnvironment } from "./runtime/environment";
import { State } from "./storage/state";

export function coreLayer(environment: CoreEnvironment) {
  return Layer.mergeAll(BunServices.layer, State.layer, environmentLayer(environment));
}

export { type CoreEnvironment, WorkspaceEnv } from "./runtime/environment";
export { type CoreDomainError, InvalidArgument, TextTooLarge, publicFailure } from "./errors";
export { ConfigConflict, ConfigInvalid, ConfigSymlink } from "./config/errors";
export { ProviderUnavailable, ResourceNotFound } from "./source/errors";
export { TransactionConflict, ReadFailed, WriteFailed } from "./storage/errors";
export type { Diagnostic, OperationResult } from "./shared";

export { getWorkspace } from "./workspace/query";
export type {
  ConfigFileView,
  ConfigLevelView,
  InstalledSkillSelectorViews,
  WorkspaceView,
} from "./workspace/domain.schema";

export { registerSource, registerConfigSource } from "./config/register";
export {
  observeConfigSource,
  adoptConfigSource,
  previewConfigAdoption,
  forgetConfig,
  previewConfigForget,
  removeConfig,
  previewConfigRemoval,
} from "./config/sources/operations";
export type {
  ConfigDeclarationOwner,
  ConfigDocument,
  ConfigLevel,
  ConfigSourceContributionRef,
  ConfigWriteResult,
  DeclarationProvenance,
  ReusableConfigDocument,
} from "./config/schema";
export type {
  AdoptConfigRequest,
  ConfigSourceContributionImpact,
  ConfigSourceDeltaImpact,
  ConfigSourceImpact,
  ConfigSourceObservation,
  ConfigSourceView,
} from "./config/domain.schema";

export { discoverSkills } from "./source/discover";
export { previewSourceRemoval, removeSource } from "./source/remove";
export type { GitTreeIdentity, SkillAddress, SourceBinding } from "./source/schema";
export type {
  DiscoveredSkillCandidate,
  DiscoveryObservation,
  RegisterSourceRequest,
  SkillProvenance,
  SkillSourceRef,
  SourceBindingView,
  SourceFileChange,
  SourceNetwork,
  SourceRemovalImpact,
  SourceRemovalRequest,
} from "./source/domain.schema";

export {
  addMember,
  addReference,
  createCollection,
  editMembers,
  importMembers,
  removeCollection,
  removeMember,
  removeReference,
  setCollectionContent,
  setLink,
} from "./collection/edit";
export {
  previewAddReference,
  previewAddToCollection,
  previewCollectionRemoval,
  previewCollectionUse,
  previewImport,
  previewLinkChange,
  previewMembershipBatch,
  previewMembershipRemoval,
  previewRemoveReference,
} from "./collection/preview";
export { previewCollectionRename, renameCollection } from "./collection/rename";
export { inspectCollection } from "./collection/inspect";
export { addUse, removeUse, setUse, addSkillUse, removeSkillUse } from "./collection/use";
export { type MemberOriginPath, skillAddressKey, sameSkillAddress } from "./collection/graph";
export { parseSelector } from "./collection/names";
export type { CollectionDeclaration, CollectionReference } from "./collection/schema";
export type {
  AddMemberRequest,
  AddReferenceRequest,
  AddSkillUseRequest,
  AddToCollectionImpact,
  CollectionEditDecision,
  CollectionInspection,
  CollectionRemovalImpact,
  CollectionRenameImpact,
  CollectionRenameRequest,
  CollectionRequest,
  CollectionUseImpact,
  CollectionView,
  CreateCollectionRequest,
  ImpactBlocker,
  ImportImpact,
  ImportMembersRequest,
  LinkChangeImpact,
  MemberEditRequest,
  MembershipAffected,
  MembershipBatchImpact,
  MembershipRemovalImpact,
  ReferenceImpact,
  RemoveMemberRequest,
  RemoveReferenceRequest,
  RemoveSkillUseRequest,
  ReviewedCollectionRenameRequest,
  ReviewedMemberEditRequest,
  SetCollectionContentRequest,
  SetLinkRequest,
  SetUseRequest,
  UseCollectionRequest,
  UseWriteResult,
} from "./collection/domain.schema";

export { installSkills } from "./installed/install";
export { uninstallSkills, previewUninstall } from "./installed/uninstall";
export { rebindSkill, previewRebind } from "./installed/rebind";
export { checkUpdate, getUpdateBaseline, previewUpdate, updateSkills } from "./installed/update";
export { rebindImpactSchema } from "./installed/domain.schema";
export type {
  InstallRequest,
  InstalledSelection,
  RebindImpact,
  RebindRequest,
  ReviewedRebindRequest,
  UninstallImpact,
  UpdateFileChange,
  UpdateObservation,
  UpdatePreview,
  UpdateRequest,
} from "./installed/domain.schema";

export {
  loadInstalledSkill,
  listInstalledResources,
  listResources,
  readInstalledResource,
  loadSkill,
  readResource,
  downloadResource,
  runSkill,
} from "./content/operations";
export type {
  DownloadResourceRequest,
  DownloadResourceResult,
  InstalledResourceResult,
  LoadedInstalledSkill,
  LoadedSkill,
  LoadSkillRequest,
  ReadResourceRequest,
  ReadResourceResult,
  ResourceDescriptor,
  RunSkillRequest,
  RunSkillResult,
} from "./content/domain.schema";

export { browseCatalog, listEffectiveUse, searchSkills } from "./catalog/query";
export { captureBodyCandidate, reviewBody, revokeBody } from "./catalog/body-grants";
export type { BodyCandidate, BodyDecision, BodyReview } from "./catalog/body-grants";
export type {
  AgentBrowseProjection,
  AgentCatalogItem,
  BrowseCatalogRequest,
  CatalogSkill,
  EffectiveUseRow,
  ManagedAgentView,
  SearchSkillsRequest,
  SearchSkillsResult,
} from "./catalog/domain.schema";
export { gc } from "./storage/gc";
