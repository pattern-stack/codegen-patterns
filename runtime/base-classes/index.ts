/**
 * Base classes barrel export
 */
export { BaseRepository } from './base-repository';
export type { BehaviorConfig, ConflictKey, ListOptions, ReadOptions, RowFilter, RowsOf, RowValue, SortTerm } from './base-repository';
export { column, hasColumn } from './table-columns';

// The scope predicate, for one table (REL-2 §3). `hopScope` is what the
// generated relations manifest calls on every traversed relation, so an include
// tree is scoped at every hop by construction (charter I3) — including through
// the `where: { <relation>: … }` EXISTS form, which an include-tree rewriter
// cannot see (REL-2 §1.4).
export {
  hopScope,
  isUnscoped,
  scopeFilter,
  scopeSql,
  tableScope,
  tenantAxisPredicate,
  UNSCOPED,
  tenantPredicateFor,
  userScopePredicateFor,
  withoutLifecycle,
} from './scope-filters';
export type {
  BaseScope,
  ChildScope,
  LinkEnd,
  OwnerScope,
  ScopeConfig,
  SeenThrough,
  TableOrAlias,
  TableScope,
  TenantAxis,
} from './scope-filters';

// The Drizzle client an app injects (SCOPE-1): every `db.query.<table>` read
// carries its table's scope at the root, in a transaction too.
export { scopedClient, unscopedClient } from './scoped-client';
export type { TableScopes } from './scoped-client';

// Joined-table inheritance (RFC-0006, #875) — the read helpers and the pair writes' parts
// (`splitByOwner`, `inSavepoint`, `inTransaction`, the write errors).
export {
  asKind,
  assertBaseOnlyKind,
  baseRowsUnder,
  EmptyKeyError,
  SeveralRowsError,
  fillDerivedColumns,
  flattenBase,
  inSavepoint,
  inTransaction,
  // For generated repositories: their own statements, run again when Postgres gave them up.
  inSavepointAgain,
  inTransactionAgain,
  KindImmutableError,
  KindMismatchError,
  KindRequiresChildError,
  MatchColumnImmutableError,
  OrphanBaseError,
  OutOfScopeWriteError,
  PAIR_TOUCH,
  PAIR_WRITE,
  RepeatedKeyError,
  splitByOwner,
} from './inheritance';
export type { BaseRows, CascadeStep, CascadeWalk, DerivedColumn, Flattened, PairWrite, ParentSource } from './inheritance';

// Versions of an entity (VERSION-1): the states, the predicate the manifest's `liveVersion` edge carries, and the
// operations a version's generated repository offers.
export { VersionOperations, VERSION_STATES, versionIs, versionState } from './versions';
export type { RowChange, VersionPart, VersionState, VersionSwap, VersionTree } from './versions';

// Ambient tenant scope (AsyncLocalStorage) — read by BaseRepository.scopePredicate,
// set at request/worker boundaries via withRequester/withUserScope/etc.
export {
  withRequester,
  requireRequester,
  tryGetRequester,
  requireRequesterScope,
  withUserScope,
  withOrgScope,
  withSuperuserScope,
  // Tenant axis (ADR-042 / TEN-1)
  getTenantId,
  withTenantScope,
  aboutUntenantedRow,
  withAllTenants,
  MissingTenantIdError,
  MissingUserIdError,
  TenantRequiredError,
  CrossTenantDeleteError,
  CrossTenantWriteError,
  CrossUserWriteError,
  SYSTEM_ACTOR_ID,
  // The actor (ADR-049 §4, ACCESS-2a)
  systemActor,
  isTheAppItself,
  NO_TENANT,
  tenantOf,
  StartedByNobodyError,
} from './tenant-context';
export { SYSTEM_ROLE } from '../access/names';
export type { RequesterContext, RequesterKind, RequesterScope } from './tenant-context';

export { BaseService } from './base-service';
export type {
  CreateInput,
  IBaseRepository,
  ServiceEventBus,
  TypedEventOptions,
  TypedWriteEvents,
  UpdateInput,
  WriteEvent,
  WrittenRow,
} from './base-service';

export {
  entitySnapshot,
  diffSnapshots,
  buildLifecycleEvent,
  buildChangeEvents,
} from './lifecycle-events';
export type { EventCategory } from './lifecycle-events';

export { BaseFindByIdUseCase, BaseListUseCase } from './base-read-use-cases';
export type { IFindByIdService, IListService } from './base-read-use-cases';

// Integration upsert config (consumed by IntegratedEntityRepository + JunctionIntegrationRepository)
export { SINK_DELETE_NAMES, type SinkDelete, type DeletedBy, type Found } from './sink-delete';
export type { IntegrationUpsertConfig, IntegrationFkResolver, IntegrationLocalFk } from './integration-upsert-config';

// Family-specific repository base classes
export { IntegratedEntityRepository } from './integrated-entity-repository';
export {
  JunctionIntegrationRepository,
  buildCompositeExternalId,
  parseCompositeExternalId,
} from './junction-integration-repository';
export type { JunctionIntegrationConfig } from './junction-integration-repository';
export { ActivityEntityRepository } from './activity-entity-repository';
export { MetadataEntityRepository } from './metadata-entity-repository';
export { KnowledgeEntityRepository } from './knowledge-entity-repository';

// Family-specific service base classes
export { IntegratedEntityService } from './integrated-entity-service';
export type { IIntegratedEntityRepository } from './integrated-entity-service';
export { ActivityEntityService } from './activity-entity-service';
export type { IActivityEntityRepository } from './activity-entity-service';
export { MetadataEntityService } from './metadata-entity-service';
export type { IMetadataEntityRepository } from './metadata-entity-service';
export { KnowledgeEntityService } from './knowledge-entity-service';

// Mixins
export { WithAnalytics } from './with-analytics';

// Library capability mixins (ADR-041.1) — layered by the `Actor` /
// `Communication` capability patterns.
export { WithActor } from './with-actor';
export type { ActorCapability, ActorConfig, IndividualActorConfig, GroupActorConfig } from './with-actor';
export { WithCommunication } from './with-communication';
export type {
	CommunicationConfig,
	RoleEdge,
	OneRoleEdge,
	ManyRoleEdge,
	Participant,
	RoleOf,
	CommunicationCapability,
} from './with-communication';

// Capability mixin contract (ADR-041) — the types a `kind: 'capability'`
// pattern's repository mixin is written against.
export type {
	CapabilityCtor,
	RepositoryCtor,
	RepositoryOf,
	EntityOf,
	TableOf,
} from './capability-mixin';
