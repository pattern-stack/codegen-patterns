---
to: "<%= outputPaths.service %>"
force: true
---
<%- generatedBanner %>
<%_
// LAYER-3 — the typed events the service's writes publish (`publishes`), each with its payload's fields and what
// supplies each (`deriveWritePayload`). Which rows exist is the derivation's; this template prints them.
const _publishes = apiSurface.service.publishes.map((p) => {
  const fields = writeEventPayloads[p.event];
  if (!fields) throw new Error(`[codegen] '${entityName}': no payload was derived for '${p.event}'.`);
  return { ...p, fields };
});
const _PAYLOAD_TEXT = {
  id: () => 'entity.id',
  column: (s) => `entity.${s.property}`,
  actor: (s) => (s.nullable ? 'actorId' : 'actorId ?? SYSTEM_ACTOR_ID'),
  nothing: () => 'null',
};
const _payloadText = (s) => _PAYLOAD_TEXT[s.from](s);
const _readsActor = (p) => p.fields.some((f) => f.source.from === 'actor');
const _systemActor = _publishes.some((p) => p.fields.some((f) => f.source.from === 'actor' && !f.source.nullable));
// LAYER-2 — the entity's API reads (`get`, `page`, `search`) are the derivation's; a child's read flat (S6), so
// their bodies, and the errors they throw, follow whether the entity is one.
const _isApiRead = (m) => m.kind === 'get' || m.kind === 'page' || m.kind === 'search';
const _apiReads = apiSurface.service.methods.filter(_isApiRead);
const _searchApi = _apiReads.find((m) => m.kind === 'search');
// FIELDS-2: an entity with custom fields has a search whether or not its YAML declares one.
const _filtersByColumn = _searchApi !== undefined && searchQuery.filters.length > 0;
_%>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject, Optional<% if (junctionFanOut.length > 0) { %>, forwardRef<% } %> } from '@nestjs/common';
<% } -%>
<% if (isInheritanceChild) { -%>
import { BadRequestError } from '<%= errorsImport %>';
<% } -%>
<%_ /* Aliased: an entity named `access` or `permission` declares a class of that name */ _%>
import type { Access as RuntimeAccess } from '<%= accessImport %>';
import { WithAnalytics } from '<%= withAnalyticsImport %>';
<% if (!patternStackWiring) { -%>
import { EVENT_BUS } from '<%= drizzleTokenImport %>';
<% } -%>
import { <%= serviceBaseSpecifier %> } from '<%= serviceBaseImport %>';
<%_ const _baseTypes = [...(patternStackWiring ? ['ServiceEventBus'] : []), ...(_publishes.length > 0 ? ['TypedWriteEvents'] : []), ...(appServiceBase ? ['KeepsProtected'] : [])]; _%>
<% if (_baseTypes.length > 0) { -%>
import type { <%= _baseTypes.join(', ') %> } from '<%= baseServiceImport %>';
<% } -%>
<% if (_publishes.length > 0) { -%>
<% if (patternStackWiring) { -%>
import type { TypedEventBus } from '<%= typedEventBusImport %>';
<% } else if (typedEventBusImport === eventsTokenImport) { -%>
import { TYPED_EVENT_BUS, TypedEventBus } from '<%= eventsTokenImport %>';
<% } else { -%>
import { TYPED_EVENT_BUS } from '<%= eventsTokenImport %>';
import { TypedEventBus } from '<%= typedEventBusImport %>';
<% } -%>
<% } -%>
<% if (_systemActor) { -%>
import { SYSTEM_ACTOR_ID } from '<%= tenantContextImport %>';
<% } -%>
import type { Permission as AppPermission } from '<%= permissionsImport %>';
import { <%= classNames.repository %> } from './<%= entityFileStem %>.repository';
<%_
// ACCESS-2c-2 — each public method starts with what it asks for, before it reads or writes. A method that returns a
// promise is `async`, so a refusal is a rejection and never a throw.
const _asks = (m) => serviceAccess.asks(m).map((line) => `    ${line}\n`).join('');
// A base whose grant doesn't cover its kinds: what each kind's row asks for beside the base's own.
const _kindAsks = serviceAccess.kindAsks;
// READ-1 §7 — the service forwards the repository's read surface verbatim:
// the same generics, the same options, the same result.
const E = classNames.entity;
const _typedInclude = apiSurface.repository.typedInclude;
// RFC-0006 (#875) S3 — which family reads exist is the derivation's call (`with_base` / cross-kind entries); the
// facts the bodies print (the base edge, the kind column, the children) come from `familyChild` / `familyBase`.
const _ACROSS = ['all_kinds', 'kind_by_id', 'list_kind', 'count_kind'];
const _isAcross = (m) => _ACROSS.includes(m.kind);
const _child = apiSurface.service.methods.some((m) => m.kind === 'with_base') ? familyChild : null;
const _base = apiSurface.service.methods.some(_isAcross) ? familyBase : null;
// LAYER-3b — which writes the service has is the derivation's call too: `create`, `update` and `delete`, over
// `BaseService`'s bodies (a child's take and return its flat row), and a natural key's upsert, with its events.
const _C = familyConstName;
// PART-4: the parts in a create's body are the use case's, not this service's.
const _ownDto = createParts.length === 0 ? classNames.createDto : `globalThis.Omit<${classNames.createDto}, ${createParts.map((p) => `'${p.key}'`).join(' | ')}>`;
const _isBodyWrite = (m) => m !== undefined && (m.kind === 'create' || m.kind === 'update' || m.kind === 'delete');
// PART-4 — a part saved in its owner's create, and what that asks.
const _isWithOwner = (m) => m.kind === 'create_with_owner' || m.kind === 'create_with_owner_ask';
const _isWrite = (m) => _isBodyWrite(m) || _isWithOwner(m) || m.kind === 'upsert_own' || m.kind === 'upsert_add' || m.kind === 'upsert_through_base' || m.kind === 'version_operation';
// VERSION-1 — the operations on a version, forwarded; none when `generate: { writes: false }` closes them.
const _versionOps = apiSurface.service.methods.filter((m) => m.kind === 'version_operation');
const _has = (...kinds) => apiSurface.service.methods.some((m) => kinds.includes(m.kind));
const _writes = apiSurface.service.methods.some(_isWrite);
// FIELDS-2: a read may ask for the custom fields too, as the repository's does.
const _cf = customFieldStore;
const _withFields = (generics) => (_cf ? generics.replace(/>$/, ', X extends RuntimeReadsCustomFields | undefined = undefined>') : generics);
const _readGenerics = _withFields(_typedInclude
  ? `<W extends ${E}Include${serviceAccess.readApart} = ${E}NoInclude, C extends ${E}Columns | undefined = undefined>`
  : `<C extends ${E}Columns | undefined = undefined>`);
const _readArgs = (_typedInclude ? '<W, C>' : '<C>').replace('>', _cf ? ', X>' : '>');
const _readOpts = (_typedInclude ? 'ReadOptions<W, C>' : 'ReadOptions<never, C>') + (_cf ? ' & { extras?: X }' : '');
const _plainResult = _typedInclude ? `${E}Result<W, C>` : `${E}Result<${E}NoInclude, C>`;
const _readResult = _cf ? `(${_plainResult} & RuntimeFieldsRead<X>)` : _plainResult;
_%>
import type {
  <%= E %>Columns,
<% if (_child) { -%>
<% if (_has('create', 'upsert_through_base')) { -%>
  <%= E %>Create,
<% } -%>
  <%= E %>Flat,
<% if (_has('update')) { -%>
  <%= E %>Update,
<% } -%>
<% } -%>
<% if (_base) { -%>
  <%= E %>FlatByKind,
  <%= E %>Kind,
  <%= E %>OfKind,
<% } -%>
<% if (_typedInclude) { -%>
  <%= E %>Include,
<% } -%>
  <%= E %>NoInclude,
  <%= E %>Result,
<% if (_cf && _writes) { -%>
  <%= E %>WithFields,
  <%= E %>Write,
<% } -%>
} from './<%= entityFileStem %>.repository';
<% if (_has('create')) { -%>
import type { <%= classNames.createDto %> } from './dto/create-<%= entityFileStem %>.dto';
<% } -%>
<% if (_child) { -%>
import { <%= _C('BASE_KEYS') %> } from './<%= entityFileStem %>.repository';
<% } -%>
<% if ((_writes || junctionFanOut.length > 0) && !eavValueTable) { -%>
import type { DrizzleTx } from '<%= drizzleTypeImport %>';
<% } -%>
<%_ /* Aliased: an entity named `page` (or `list_query`, `row_filter`, `sort_term`) declares a class of that name, imported below */ _%>
import { hasColumn, type ListOptions, type ReadOptions, type RowFilter as RuntimeRowFilter, type SortTerm as RuntimeSortTerm } from '<%= baseRepositoryImport %>';
import { buildPage, resolveListQuery, unknownSortColumn, type ListQuery as RuntimeListQuery, type Page as RuntimePage } from '<%= paginationImport %>';
import { <%= entityNamePlural %>, type <%= classNames.entity %> } from './<%= entityFileStem %>.entity';
<% if (_child) { -%>
import { <%= _child.baseTable %> } from '<%= _child.baseImportPath %>';
import { flattenBase } from '<%= inheritanceImport %>';
<% } else { -%>
import { <%= shapes.shapesConst %>, type <%= classNames.entity %>ReadOptions, type <%= classNames.entity %>ResultOfRead } from './<%= entityFileStem %>.shapes';
<% } -%>
<% if (_cf) { -%>
import type { CustomFieldDescription as RuntimeCustomFieldDescription, CustomFieldInputs as RuntimeCustomFieldInputs, CustomFieldsFound as RuntimeCustomFieldsFound, FieldsRead as RuntimeFieldsRead, ReadsCustomFields as RuntimeReadsCustomFields } from '<%= customFieldsImport %>';
import { customFieldIn } from '<%= queryFieldsImport %>';
<% } -%>
<% if (_searchApi && !_filtersByColumn) { -%>
import { and } from 'drizzle-orm';
<% } else if (_searchApi) { -%>
import { and<% if (searchQuery.filters.some((f) => !f.ordered)) { %>, eq<% } %><% if (searchQuery.searchField) { %>, ilike<% } %>, type SQL } from 'drizzle-orm';
<% if (searchQuery.ranged) { -%>
import { columnFilter } from '<%= columnFilterImport %>';
import type { Ranged as RuntimeRanged } from '<%= filterRangesImport %>';
<% } -%>
<% } -%>
<% if (eavEnabled) { -%>
import { FieldValueService } from '<%= eavFieldValueImportDir %>/<%= eavFieldValueStem %>.service';
<% } -%>
<% if (eavValueTable) { -%>
import { toEavRows, mergeEavRows } from '<%= eavHelpersImport %>';
import type { DrizzleTx } from '<%= drizzleTypeImport %>';
import { <%= eavDefinitionPascal %>Repository } from '<%= eavDefinitionImportDir %>/<%= eavDefinitionEntityStem %>.repository';
<% } -%>
<%_ /* JUNC-0 — each junction this entity is mirrored onto: its service, link + row types, and the counterparty type */ _%>
<%_ junctionFanOut.forEach(fan => { _%>
import { <%= fan.junction.serviceClass %>, <%= fan.junction.linkInputType %> } from '<%= fan.junctionServiceImport %>';
import type { <%= fan.junction.entityClass %> } from '<%= fan.junctionEntityImport %>';
<%_ if (fan.importCounterparty) { _%>
import type { <%= fan.counterpartyPascal %> } from '<%= fan.counterpartyEntityImport %>';
<%_ } _%>
<%_ }) _%>

<% if (_searchApi) { -%>
<% if (_filtersByColumn) { -%>
/** The list query (paging + sort) plus the filters declared in <%= entityName %>.yaml's `queries: - name: search`. */
<% } else { -%>
/** The list query (paging + sort) plus the custom fields to match. */
<% } -%>
export interface <%= searchQuery.inputTypeName %> extends RuntimeListQuery {
<% searchQuery.filters.forEach((f) => { -%>
  <%= f.camelName %>?: <%- f.ordered ? `RuntimeRanged<${f.tsType}>` : f.tsType %>;
<% }) -%>
<% if (searchQuery.searchField) { -%>
  search?: string;
<% } -%>
<% if (_cf) { -%>
  /** Custom fields to match, by key. */
  fields?: RuntimeCustomFieldInputs;
<% } -%>
}

<% } -%>
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.service %> extends WithAnalytics(
  <%= serviceBaseClass %><<%= classNames.repository %>, <%= classNames.entity %>>,
) {
  protected override readonly entityName = '<%= entityName %>';
  protected override readonly entityLabel = '<%= apiSurface.className %>';
  /** Over this app's own permissions: one it doesn't have is a compile error. */
  declare protected readonly access: RuntimeAccess<AppPermission>;
<%_ if (apiSurface.lifecycleEventsDisabledBy) { _%>
<%_ const _off = apiSurface.lifecycleEventsDisabledBy; _%>

  // <%= _off.doc.name %>'s YAML: `<%= _off.path.join('.') %>: false`. A write records no lifecycle events.
  protected override readonly emitLifecycleEvents = false;
<%_ } _%>
<%_ if (declaredTimes.length > 0) { _%>

  // Declared in the YAML, and made by no behavior: an event about a row holds them like any other field.
  protected override readonly declaredTimes = new globalThis.Set([<%- declaredTimes.map((prop) => `'${prop}'`).join(', ') %>]);
<%_ } _%>
<%_ if (_cf) { _%>

  // `custom_fields:`: a write takes them under `fields`, and its events say which changed, one by one.
  protected override readonly hasCustomFields = true;
<%_ } _%>
<%_ if (_child) { _%>

  // RFC-0006 §5, A11 — a child write is announced under the base's name too, with the base's slice of the row.
  protected override readonly baseEntityName = '<%= _child.baseName %>';
  protected override readonly baseSliceKeys = <%= _C('BASE_KEYS') %>;
<%_ } _%>
<%_ if (_publishes.length > 0) { _%>

  /**
   * The event each write publishes (`emits:` in <%= entityName %>.yaml), in the write's transaction. The compiler holds
   * each payload to its declared event.
   */
  protected override readonly typedWriteEvents: TypedWriteEvents<<%= E %><%= _child ? 'Flat' : '' %>> = {
<%_ _publishes.forEach((p) => { _%>
    <%= p.write %>: (entity, options<%= _readsActor(p) ? ', actorId' : '' %>) =>
      this.typedEvents.publish(
        '<%= p.event %>',
        entity.id,
        {
<%_ p.fields.forEach((f) => { _%>
          <%= f.property %>: <%- _payloadText(f.source) %>,
<%_ }) _%>
        },
        options,
      ),
<%_ }) _%>
  };
<%_ } _%>

<% if (!patternStackWiring) { -%>
  /** Injected by NestJS when EventsModule is registered. */
  @Optional() @Inject(EVENT_BUS)
  protected override eventBus: any = undefined;

<% } -%>
<%_ /* L1 — the parameters are the class graph's edges from this service (`serviceConstructorParams`); a junction's service is one under pattern-stack wiring (PW-3c), a Nest property below otherwise */ _%>
  constructor(
<%_ serviceConstructorParams.forEach((p) => { _%>
    <%= p.modifier %> <%= p.property %>: <%= p.type %>,
<%_ }) _%>
  ) {
    super(repository);
    // findById / findByIds / list are forwarded below and the API reads are defined
    // there — a method of that name (or `count`) on a pattern's service base would
    // never run, so construction throws, naming it.
    this.claimGeneratedReads(<%= classNames.service %>, [<%- _apiReads.map((m) => `'${m.name}'`).join(', ') %>], '<%= serviceAccess.readPermission %>');
<%_ /* VERSION-1 — the repository's list, not this service's: with writes off this service has none, and the names are held all the same */ _%>
<%_ const _operations = apiSurface.repository.methods.filter((m) => m.kind === 'version_operation'); _%>
<%_ if (_operations.length > 0) { _%>
    // Nor may that base have an operation on a version of its own: this service <%= _versionOps.length > 0 ? 'declares them' : 'has none, because its writes are off' %>.
    this.claimVersionOperations(<%= classNames.service %>, [<%- _operations.map((m) => `'${m.name}'`).join(', ') %>]);
<%_ } _%>
  }

  /** What every read of a <%= entityName %> asks for, those inherited from <%= serviceBaseClass %> among them. */
  protected override requireRead(): void {
<%- serviceAccess.askRead.map((line) => `    ${line}\n`).join('') -%>
  }
<%_ if (serviceAccess.checksKinds) { _%>
<%_ const _kindOf = apiSurface.repository.methods.find((r) => r.kind === 'kind_of'); _%>

  /**
   * Asks for what a row of each of these kinds needs beside what a <%= entityName %> does: holding the one doesn't mean holding the
   * other (`ACCESS.md` says which kinds, and why).
   */
  private requireForKinds(
    kinds: readonly <%= E %>Kind[],
    asks: globalThis.Partial<globalThis.Record<<%= E %>Kind, readonly AppPermission[]>>,
  ): void {
    for (const kind of kinds) {
      for (const permission of asks[kind] ?? []) this.access.require(permission);
    }
  }
<%_ if (_kindOf) { _%>

  /** The same, for the row an update or a delete is about to change, read on the caller's transaction. No such row: not found. */
  private async requireForKindOf(
    id: string,
    asks: globalThis.Partial<globalThis.Record<<%= E %>Kind, readonly AppPermission[]>>,
    tx?: DrizzleTx,
  ): Promise<void> {
    const kind = await this.repository.<%= _kindOf.name %>(id, tx);
    if (kind === null) throw this.notFound(id);
    this.requireForKinds([kind], asks);
  }
<%_ } _%>
<%_ } _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1 §7) — pass-through, not composition
  //
  // DELEGATION ONLY: the repository's signatures, forwarded so a use case or the
  // HTTP layer can carry a column mask<% if (_typedInclude) { %> and an allowlisted include<% } %> to the
  // one place that executes and scopes it. No join logic, no sibling-repository
  // calls, no navigator — the navigator is REL-3's (#588).
  // ═══════════════════════════════════════════════════════════════════════
<%_
// ADR-046 — this template PRINTS the service's methods: one loop over the
// derivation's emitted `apiSurface.service.methods`, `m.kind` choosing the body.
// Every method name, parameter name and callee (`m.delegatesTo.method`) is
// printed, never built. A forwarder's body follows its callee's shape — the
// repository method it delegates to. The TS text beside the names comes from
// `queryTypes`, keyed by the derived name (PLAN §4.3).
const _methods = apiSurface.service.methods.filter((m) => m.emitted);
const _repoMethods = apiSurface.repository.methods;
const _calleeKind = (m) => {
  const callee = _repoMethods.find((r) => r.name === m.delegatesTo.method);
  return callee ? callee.kind : null;
};
// Sections: a banner opens each group of kinds; the read surface closes with the
// inherited-methods comment, the `queries:` forwarders with a blank line.
const _group = (m) =>
  m.kind.startsWith('junction_') ? 'junction'
  : m.kind.startsWith('eav_') ? 'eav'
  : _isApiRead(m) ? 'api'
  : m.kind === 'with_base' || m.kind === 'list_flat' || m.kind === 'count_flat' || _isAcross(m) || m.kind === 'orphans' || _isWrite(m) ? 'read'
  : m.kind;
_%>
<%_ _methods.forEach((m, i) => { _%>
<%_ const _prev = i > 0 ? _group(_methods[i - 1]) : null; _%>
<%_ const _next = i + 1 < _methods.length ? _group(_methods[i + 1]) : null; _%>
<%_ const _first = _prev !== _group(m); _%>
<%_ const _last = _next !== _group(m); _%>
<%_ if (m.kind === 'read') { _%>
<%_ const _p = m.params[0].name; _%>
<%_ const _callee = _calleeKind(m); _%>
<%_ if (_callee === 'find_by_id') { _%>

  override async <%= m.name %><%- _readGenerics %>(
    <%= _p %>: string,
    <%= m.params[1].name %>?: <%- _readOpts %>,
  ): Promise<<%- _readResult %> | null> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><%- _readArgs %>(<%= _p %>, <%= m.params[1].name %>);
  }
<%_ } else if (_callee === 'find_by_ids') { _%>

  override async <%= m.name %><%- _readGenerics %>(
    <%= _p %>: readonly string[],
    <%= m.params[1].name %>?: <%- _readOpts %>,
  ): Promise<Array<<%- _readResult %>>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><%- _readArgs %>(<%= _p %>, <%= m.params[1].name %>);
  }
<%_ } else { _%>

  override async <%= m.name %><%- _readGenerics %>(
    <%= _p %>?: ListOptions<typeof <%= entityNamePlural %>> & <%- _readOpts %>,
  ): Promise<Array<<%- _readResult %>>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><%- _readArgs %>(<%= _p %>);
  }
<%_ } _%>
<%_ } else if (m.kind === 'list_flat') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /** This kind's rows, flat, filtered and sorted on the base's columns — the base's `<%= apiSurface.repository.methods.find((r) => r.name === m.delegatesTo.method).delegatesTo.method %>` (RFC-0006 §3.3). What the HTTP list reads. */
  async <%= m.name %><W extends <%= E %>Include<%- serviceAccess.readApart %> = <%= E %>NoInclude>(
    <%= _p[0] %>?: ListOptions<typeof <%= _child.baseTable %>>,
    <%= _p[1] %>?: { with?: W },
  ): Promise<Array<<%= E %>Flat<W>>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><W>(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else if (m.kind === 'count_flat') { _%>

  /** How many rows `<%= apiSurface.service.methods.find((x) => x.kind === 'list_flat').name %>` ranges over, on the same scope. */
  async <%= m.name %>(<%= m.params[0].name %>?: RuntimeRowFilter<typeof <%= _child.baseTable %>>): Promise<number> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %>(<%= m.params[0].name %>);
  }
<%_ } else if (m.kind === 'with_base' || _isAcross(m) || m.kind === 'orphans') { _%>
<%_ /* RFC-0006 (#875) §3 — the family reads, forwarded verbatim: the repository's names, params and result. */ _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ if (m.kind === 'with_base' && m.returns === 'one') { _%>

  // RFC-0006 §3.2 — the base row, flat: the repository's `findWithBase` / `findManyWithBase`, forwarded.
  async <%= m.name %><W extends <%= E %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= E %>NoInclude, C extends <%= E %>Columns | undefined = undefined>(
    <%= _p[0] %>: string,
    <%= _p[1] %>?: ReadOptions<W, C>,
  ): Promise<<%= E %>Flat<W, C> | null> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><W, C>(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else if (m.kind === 'with_base') { _%>

  async <%= m.name %><W extends <%= E %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= E %>NoInclude, C extends <%= E %>Columns | undefined = undefined>(
    <%= _p[0] %>: readonly string[],
    <%= _p[1] %>?: ReadOptions<W, C>,
  ): Promise<Array<<%= E %>Flat<W, C>>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><W, C>(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else if (m.kind === 'orphans') { _%>

  async <%= m.name %>(<%= _p[0] %>?: { limit?: number }): Promise<<%= E %>[]> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>);
  }
<%_ } else { _%>
<%_ if (!_isAcross(_methods[i - 1])) { _%>

  // RFC-0006 §3.3 — reading across kinds: the repository's, forwarded.
<%_ } _%>
<%_ if (m.kind === 'all_kinds') { _%>
  async <%= m.name %>(
    <%= _p[0] %>?: ListOptions<typeof <%= entityNamePlural %>> & { kinds?: readonly <%= E %>Kind[] },
  ): Promise<<%= E %>OfKind[]> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    this.requireForKinds(<%= _p[0] %>?.kinds ?? [<%- _kindAsks(m).kinds %>], <%- _kindAsks(m).text %>);
<%_ } _%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>);
  }
<%_ } else if (m.kind === 'kind_by_id') { _%>

  async <%= m.name %>(<%= _p[0] %>: string): Promise<<%= E %>OfKind | null> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    const row = await this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>);
    // Which kind it is, only the row says.
    if (row !== null) this.requireForKinds([row.<%= _base.discriminatorProp %>], <%- _kindAsks(m).text %>);
    return row;
<%_ } else { _%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>);
<%_ } _%>
  }
<%_ } else if (m.kind === 'list_kind') { _%>

  async <%= m.name %><K extends keyof <%= E %>FlatByKind>(
    <%= _p[0] %>: K,
    <%= _p[1] %>?: ListOptions<typeof <%= entityNamePlural %>>,
  ): Promise<Array<<%= E %>FlatByKind[K]>> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    this.requireForKinds([<%= _p[0] %>], <%- _kindAsks(m).text %>);
<%_ } _%>
    return this.repository.<%= m.delegatesTo.method %><K>(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else { _%>

  async <%= m.name %>(<%= _p[0] %>: <%= E %>Kind, <%= _p[1] %>?: RuntimeRowFilter<typeof <%= entityNamePlural %>>): Promise<number> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    this.requireForKinds([<%= _p[0] %>], <%- _kindAsks(m).text %>);
<%_ } _%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } _%>
<%_ } _%>
<%_ } else if (_isBodyWrite(m)) { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ const _row = savedRow.type; _%>
<%_ if (!_isBodyWrite(_methods[i - 1])) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The entity's writes (LAYER-3b)
  //
<%_ if (_has('create') && _has('update')) { _%>
  // Each records its events in the write's own transaction (`createRow`,
  // `updateRow`, `deleteRow`, in BaseService). With `generate: { writes: false }`
  // this service has none of them.
<%_ } else if (_has('create')) { _%>
  // It records its events in the write's own transaction (`createRow`, in
  // BaseService). There is no update or delete: rows are only ever added
  // (`insert_only`). With `generate: { writes: false }` there is no create either.
<%_ } else { _%>
  // Each records its events in the write's own transaction (`updateRow`,
  // `deleteRow`, in BaseService). There is no create: every kind has a child
  // table, so a row is created through its child. With
  // `generate: { writes: false }` this service has none of them.
<%_ } _%>
<%_ if (_child) { _%>
  // A <%= entityName %> is written flat (RFC-0006 §4.1): the base's columns and this table's, both rows at once.
<%_ } _%>
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ if (m.kind === 'create') { _%>

  /** Takes every field a create request must have, and any other column of the row. */
  async <%= m.name %>(<%= _p[0] %>: <%- _cf ? `globalThis.Omit<${_ownDto}, 'fields'> & ${E}Write` : `${_ownDto} & ${_child ? `${E}Create` : `globalThis.Partial<${E}>`}` %>, <%= _p[1] %>?: DrizzleTx): Promise<<%= _row %>> {
<%- _asks(m) -%>
    return this.createRow(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else if (m.kind === 'update') { _%>

<%_ if (_p[3]) { _%>
  /** `savedBeside`: custom fields are saved with it, so it is an update even when `<%= _p[1] %>` names no column. */
<%_ } _%>
  async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: <%- _child ? `${E}Update` : _cf ? `${E}Write` : `globalThis.Partial<${E}>` %>, <%= _p[2] %>?: DrizzleTx<% if (_p[3]) { %>, <%= _p[3] %>?: { savedBeside?: boolean }<% } %>): Promise<<%= _row %>> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    await this.requireForKindOf(<%= _p[0] %>, <%- _kindAsks(m).text %>, <%= _p[2] %>);
<%_ } _%>
    return this.updateRow(<%= _p.join(', ') %>);
  }
<%_ } else { _%>

  async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>?: DrizzleTx): Promise<void> {
<%- _asks(m) -%>
<%_ if (_kindAsks(m)) { _%>
    await this.requireForKindOf(<%= _p[0] %>, <%- _kindAsks(m).text %>, <%= _p[1] %>);
<%_ } _%>
    return this.deleteRow(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } _%>
<%_ } else if (m.kind === 'create_with_owner') { _%>
<%_ const [_owner, _input, _tx] = m.params.map((x) => x.name); _%>
<%_ const _in = apiSurface.inOwnersCreate; _%>
<%_ const _taken = [_in.keyProperty, _in.tenantProperty].filter(Boolean); _%>

  /**
   * A new <%= entityName %> of a <%= _in.owner %> made on `<%= _tx %>`, in the <%= _in.owner %>'s own create: it asks what that create asks, and
   * refuses a <%= _in.owner %> from anywhere else. To add one to a <%= _in.owner %> that is already there, call `create`.
   */
  async <%= m.name %>(
    <%= _owner %>: { readonly id: string<% if (_in.tenantProperty) { %>; readonly <%= _in.tenantProperty %>: string | null<% } %><% if (_in.userProperty) { %>; readonly <%= _in.userProperty %>: string | null<% } %> },
    <%= _input %>: globalThis.Omit<<%- _cf ? `globalThis.Omit<${_ownDto}, 'fields'> & ${E}Write` : `${_ownDto} & ${_child ? `${E}Create` : `globalThis.Partial<${E}>`}` %>, <%- _taken.map((prop) => `'${prop}'`).join(' | ') %>>,
    <%= _tx %>: DrizzleTx,
  ): Promise<<%= savedRow.type %>> {
<%- _asks(m) -%>
    const ownerId = this.ownerMadeHere(<%= _owner %>, '<%= _in.owner %>', <%= _tx %>);
    return this.createRow(
      {
        ...<%= _input %>,
<%_ if (_in.userProperty) { _%>
        <%= _in.userProperty %>: <%= _input %>.<%= _in.userProperty %> ?? <%= _owner %>.<%= _in.userProperty %> ?? undefined,
<%_ } _%>
        <%= _in.keyProperty %>: ownerId,
<%_ if (_in.tenantProperty) { _%>
        <%= _in.tenantProperty %>: <%= _owner %>.<%= _in.tenantProperty %>,
<%_ } _%>
      } as globalThis.Parameters<<%= classNames.repository %>['create']>[0],
      <%= _tx %>,
    );
  }
<%_ } else if (m.kind === 'create_with_owner_ask') { _%>

  /**
   * Asks for what `createWithOwner` asks, and writes nothing. For the owner's create, before its first write: a refusal
   * after it would leave the owner's event out, on a bus that isn't part of the transaction.
   */
  <%= m.name %>(): void {
<%- _asks(m) -%>
  }
<%_ } else if (m.kind === 'upsert_through_base') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /** Base on its natural key, then this table on `id`, one transaction; what changed is published in it, and nothing when nothing did. */
  async <%= m.name %>(
    <%= _p[0] %>: <%= E %>Create,
    <%= _p[1] %>?: DrizzleTx,
  ): Promise<{ row: <%= E %>Flat; created: boolean; changed: boolean; baseCreated: boolean }> {
<%- _asks(m) -%>
    return this.writing(<%= _p[1] %>, async (handle) => {
      const result = await this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>, handle);
      await this.emitUpserted(result, handle);
      return result;
    }, ['created', 'updated'], { again: true });
  }
<%_ } else if (m.kind === 'upsert_own' || m.kind === 'upsert_add') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

<%_ if (m.kind === 'upsert_add') { _%>
  // `natural_key: true` on rows that are only ever added: a row that is there is returned as it is, and records nothing.
<%_ } else { _%>
  // RFC-0006 §4.2 — `natural_key: true`: one statement, `INSERT … ON CONFLICT … DO UPDATE`, and beside it the events of
  // what it changed: none for a row that was already so.
<%_ } _%>
  async <%= m.name %>(
    <%= _p[0] %>: globalThis.Partial<<%= E %>><% if (_cf) { %> & { fields?: never }<% } %>,
    <%= _p[1] %>?: DrizzleTx,
  ): Promise<{ row: <%= E %>; created: boolean; changed: boolean }> {
<%- _asks(m) -%>
    return this.writing(<%= _p[1] %>, async (handle) => {
      const result = await this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>, handle);
      await this.emitUpserted(result, handle);
      return result;
    }, ['created', 'updated'], { again: true });
  }
<%_ } else if (m.kind === 'version_operation') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ const _op = versionOperation(m.name); _%>
<%_ const _swaps = _repoMethods.find((r) => r.name === m.delegatesTo.method).returns === 'swap'; _%>
<%_ if (m === _versionOps[0]) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The operations on a version (version_of, VERSION-1)
  // The repository's, which hold the locks and the refusals. Each is a write of the version's row, so it records what a
  // write records, for every version that changed and in the operation's transaction (LAYER-3). No CHANGE events: the
  // row before isn't read.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>

  /** <%- _op.about %> */
<%_ if (_op.announces === null) { _%>
  async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %><%= _op.txRequired ? '' : '?' %>: DrizzleTx): Promise<<%= E %>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _p.join(', ') %>);
  }
<%_ } else { _%>
  async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %><%= _op.txRequired ? '' : '?' %>: DrizzleTx): Promise<<%= E %>> {
<%- _asks(m) -%>
    return this.writing(
      <%= _p[1] %>,
      async (handle) => {
<%_ if (_swaps) { _%>
        const { version, closed } = await this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>, handle);
        if (closed) await this.recordWrite('<%= _op.announces %>', closed, undefined, handle);
<%_ } else { _%>
        const version = await this.repository.<%= m.delegatesTo.method %>(<%= _p[0] %>, handle);
<%_ } _%>
        await this.recordWrite('<%= _op.announces %>', version, undefined, handle);
        return version;
      },
      '<%= _op.announces %>',
      { again: true },
    );
  }
<%_ } _%>
<%_ } else if (_isApiRead(m)) { _%>
<%_
// LAYER-2 — the bodies the read use cases had, moved here as they were; the use cases call these in one line. Each
// reads through this service's own repository (`m.delegatesTo`). The default sort's table is a child's base's, since its
// default list is base-rooted (S5).
const _sortTable = _child ? _child.baseTable : entityNamePlural;
const _sortTimestamps = defaultSort === 'created_at';
const _repoKind = (kind) => _repoMethods.find((r) => r.kind === kind);
// A caller sorts by a column of the answer (HTTP-1): by one the answer leaves out, the order would say what it holds.
// With no `timestamps`, `resolveListQuery`'s own default (`created_at`) is no column to look up: a declared one of that name
// is sorted by when it is asked for, like any other.
const _sortable = (table, hidden, query) =>
  `${_sortTimestamps ? '' : `!!${query}?.sort_by && `}hasColumn(${table}, sortColumn)${hidden.length > 0 ? ` && ![${hidden.map((c) => `'${c}'`).join(', ')}].includes(sortColumn)` : ''}`;
_%>
<%_ if (_first) { _%>
  // ═══════════════════════════════════════════════════════════════════════
  // The entity's API reads (LAYER-2, ADR-049)
  //
  // What the read routes and commands call: the default shape and the
  // not-found live here, not in a use case. The plain forwarders above stay
  // plain (no options → the plain row, a missing one → null, READ-1 §2.3).
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ if (m.kind === 'get') { _%>
<%_ const [_id, _read] = m.params.map((p) => p.name); _%>
<%_ if (_child) { _%>

  /**
   * RFC-0006 §3.2, §5: a <%= entityName %> is read FLAT — `<%= m.delegatesTo.method %>`, one statement, the base's columns
   * hoisted to the root — so the base relation is never an include. `<%= _read %>` is a typed include TREE, not a client
   * string: the controller already resolved `?include=` against the route's allowlist (REL-2 §5). A missing row throws.
   */
  async <%= m.name %><TWith extends <%= E %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= E %>NoInclude>(
    <%= _id %>: string,
    <%= _read %>?: TWith,
  ): Promise<<%= E %>Flat<TWith>> {
<%- _asks(m) -%>
    const entity = await this.repository.<%= m.delegatesTo.method %><TWith>(
      <%= _id %>,
      <%= _read %> === undefined ? undefined : { with: <%= _read %> },
    );
<%_ } else { _%>

  /**
   * HTTP-1: with no `<%= _read %>`, a <%= entityName %> comes back `http.detailed` — the columns an answer may hold, each
   * entity it refers to as its reference, its parts in full — in one statement. A caller passing its own read options
   * (`<%= shapes.shapesConst %>.detailed` for every column) gets exactly those, and the exact nested result type,
   * because `R` is inferred at the call site. A missing row throws.
   */
  async <%= m.name %><R extends <%= E %>ReadOptions = typeof <%= shapes.shapesConst %>.http.detailed>(
    <%= _id %>: string,
    <%= _read %>?: R,
  ): Promise<<%= E %>ResultOfRead<R>> {
<%- _asks(m) -%>
    // The repository's result type is `ResultOf` over the same options; its generic parameters cannot be inferred
    // through `R`, so the row is typed by the read that produced it.
    const entity = (await this.repository.<%= m.delegatesTo.method %>(<%= _id %>, (<%= _read %> ?? <%= shapes.shapesConst %>.http.detailed) as never)) as unknown as
      | <%= E %>ResultOfRead<R>
      | null;
<%_ } _%>
    if (entity === null || entity === undefined) throw this.notFound(<%= _id %>);
    return entity;
  }
<%_ } else if (m.kind === 'page') { _%>
<%_ const [_query, _opts] = m.params.map((p) => p.name); _%>
<%_ const _count = _repoKind('count'); _%>

  /**
   * Paginated list of <%= entityNamePlural %> (pagination-by-default).
   *
<%_ if (_child) { _%>
   * Composes the flat list read (`<%= _repoKind('list_flat').name %>`, or `<%= m.delegatesTo.method %>` + `flattenBase` when it is child-rooted) + its
   * count into a `Page<<%- E %>Flat>` envelope. Defaults: page 1,
<%_ } else { _%>
   * Composes `<%= m.delegatesTo.method %>({ where, limit, offset, sort })` + `<%= _count.name %>(where)`
   * into a `Page<<%- E %>>` envelope. Defaults: page 1,
<%_ } _%>
<%_ if (_sortTimestamps) { _%>
   * pageSize 50 (max 200), sort `created_at desc, id desc`. `total`/`pageCount`
<%_ } else { _%>
   * pageSize 50 (max 200), sort `id desc` — <%= _sortTable %> declares no
   * `timestamps` behavior, so there is no `created_at` to sort by; the uuid
   * primary key is already a total order, which is what the tie-break is for.
   * `total`/`pageCount`
<%_ } _%>
   * reflect the (optionally filtered) set, so pagination composes with where
   * filters orthogonally — it works fully unfiltered too. `<%= _opts %>.where` is the
   * filter seam — a ROW FILTER, `(t) => eq(t.name, x)`, handed whichever table
   * handle the executing path holds (READ-1 §4); the same value reaches the list and
   * the count, so the page and its total describe one set: the entity's search, when its YAML declares one, ANDs
   * its predicates and pages through here, so search and list share one
   * envelope (#744).
   *
<%_ if (_sortTimestamps) { _%>
   * v1 ENGINE = OFFSET. `nextCursor` is computed from the last row and emitted
   * (contract-stable), but cursor-REQUEST honoring (keyset seek) is DEFERRED:
   * `resolved.cursor` is accepted and ignored here. The keyset swap belongs in
   * the marked seam below — fetch by `WHERE (created_at, id) < decodeCursor(cursor)`
   * instead of `offset` — and is otherwise invisible to the controller/UI.
<%_ } else { _%>
   * v1 ENGINE = OFFSET, and `nextCursor` is always null here: the cursor encodes
   * `(created_at, id)`, which this entity has no `created_at` for. Add the
   * `timestamps` behavior to the YAML if you want cursor paging.
<%_ } _%>
<%_ if (_child) { _%>
   *
   * RFC-0006 §3.2, §3.3, §5: a <%= entityName %> list is FLAT. `include` is the typed include tree the controller
   * resolved against the allowlist (REL-2 §5); the base relation is never one (it is in the body).
   *
   * Two roots, both ONE statement (charter I4):
   *  - BASE-rooted (default): `<%= _repoKind('list_flat').name %>` is the base's `listKind('<%= familyChild.as %>')`, so the default
   *    sort and a sort on a base column work. The include rides the same statement.
   *  - CHILD-rooted: a sort on a column of this table, or any `where` (a row filter on `<%= entityNamePlural %>`; a
   *    search names only this table's columns, R7). It reads `<%= m.delegatesTo.method %>` with the base joined in and hoists the
   *    base's columns (`flattenBase`). A base column cannot order this root (RFC-0006 §8), so a `sort_by` that names
   *    one together with a `where` is a 400 (`sort_not_combinable`); with no `sort_by` the order is `id desc`.
   *
   * The roots treat a base row with no child row differently, on purpose: the base-rooted read throws
   * `OrphanBaseError` (a whole page fails loudly, as the corruption it is), while the child-rooted read starts at
   * this table and never sees the row.
   */
  async <%= m.name %><TWith extends <%= E %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= E %>NoInclude>(
    <%= _query %>?: RuntimeListQuery,
    <%= _opts %>: { include?: TWith; where?: RuntimeRowFilter<typeof <%= entityNamePlural %>> } = {},
  ): Promise<RuntimePage<<%= E %>Flat<TWith>>> {
<%- _asks(m) -%>
    const { include: includeTree, where: whereClause } = <%= _opts %>;
<%_ } else { _%>
   *
   * HTTP-1: with no `read`, each row is the `http.summary`, the columns an answer may hold: <% if (shapes.summaryOrigin) { %>those
   * `<%= shapes.summaryOrigin %>` lists<% } else { %>all of them<% } %>, with each entity it refers to as its reference. A caller passing its own read
   * options (the controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets
   * exactly those. Every hop is scoped by the relations manifest, so pagination composes with a nested read without
   * widening what the reader can see.
<%_ if (_cf) { _%>
   *
   * FIELDS-2: `fields` keeps the rows whose custom fields have these values, and a `sort_by` of `fields.<key>` sorts by one,
   * with the rows that don't have it last. Their keys are looked up first, in one statement.
<%_ } _%>
   */
  async <%= m.name %><R extends <%= E %>ReadOptions = typeof <%= shapes.shapesConst %>.http.summary>(
    <%= _query %>?: RuntimeListQuery,
    <%= _opts %>: { read?: R; where?: RuntimeRowFilter<typeof <%= _sortTable %>><% if (_cf) { %>; fields?: RuntimeCustomFieldInputs<% } %> } = {},
  ): Promise<RuntimePage<<%= E %>ResultOfRead<R>>> {
<%- _asks(m) -%>
    const { read: readShape = <%= shapes.shapesConst %>.http.summary, where: <%= _cf ? 'rowFilter, fields: fieldValues' : 'whereClause' %> } = <%= _opts %>;
<%_ } _%>
    const resolvedQuery = resolveListQuery(<%= _query %>);
<%_ if (_cf) { _%>

    // A custom field's key is read before a column's name is turned to camelCase, so `fields.due_date` stays that key.
    const sortField = customFieldIn(resolvedQuery.sortBy);
    const { where: fieldFilter, sort: fieldValue }: RuntimeCustomFieldsFound = await this.repository.<%= apiSurface.repository.methods.find((x) => x.kind === 'fields_search').name %>({ fields: fieldValues, sortBy: sortField ?? undefined });
    const whereClause: typeof rowFilter = fieldFilter === undefined ? rowFilter : (t) => and(rowFilter?.(t), fieldFilter(t));
<%_ } _%>

<%_ if (_sortTimestamps) { _%>
    // Default sort: `created_at desc, id desc` (id is the stable keyset
    // tie-break). A caller `sort_by` that names a real column is honored in the
    // requested direction with the id tie-break appended; one that names no
    // column is refused (HTTP-1).
<%_ } else { _%>
    // Default sort: `id desc`. This entity has no `timestamps` behavior, and
    // needs no `created_at`: the uuid primary key is already a total order,
    // which is the property the tie-break exists for. `resolveListQuery` still
    // defaults `sort_by` to `created_at`, so a column is looked up only when the
    // caller names one: a real one is honored in the requested direction with
    // the id tie-break appended; one that names no column is refused (HTTP-1).
<%_ } _%>
    //
    // Expressed as COLUMN KEYS, not a rendered SQL fragment: the repository
    // renders it against whichever table handle the executing path holds, and the
    // relational query builder (the `with`-include path) aliases the root table
    // (REL-2 §2.4). A pre-rendered fragment would name `<%= _sortTable %>`,
    // which is not in scope there.
    const sortColumn = resolvedQuery.sortBy.replace(
      /_([a-z])/g,
      (_m: string, c: string) => c.toUpperCase(),
    );
<%_ if (_child) { _%>
    // `hasColumn` — the repository's own column test (an own-key check, so `?sort_by=to_string` is unknown).
    // A column BOTH tables carry (`id`, `kind`, the tenant column) orders this table's own read when a filter makes
    // the read child-rooted, and the base's otherwise — it is only a base column to refuse when this table lacks it.
    const inBase = <%- _sortable(_child.baseTable, hiddenColumns.base, _query) %>;
    const inChild = <%- _sortable(entityNamePlural, hiddenColumns.own, _query) %>;
    const isChildColumn = inChild && (whereClause !== undefined || !inBase);
    const isBaseColumn = inBase && !isChildColumn;
    if (<%= _query %>?.sort_by && !inBase && !inChild) throw unknownSortColumn(<%= _query %>.sort_by, '<%= entityName %>');
    const childRooted = whereClause !== undefined || isChildColumn;
    // RFC-0006 §8: no single read filters on this table's columns and sorts on the base's. A caller who NAMES a base
    // column with a filter is refused, not answered in another order. (A request that names no `sort_by` is not
    // refused: it gets the child-rooted default, `id desc`.)
    if (whereClause !== undefined && isBaseColumn && <%= _query %>?.sort_by) {
      throw new BadRequestError(
        `sort_by '${resolvedQuery.sortBy}' is a column of <%= familyChild.baseName %> and cannot be combined with this filter in v1: sort on a <%= entityName %> column, or drop the filter.`,
        { code: 'sort_not_combinable' },
      );
    }
    const sortTerms: RuntimeSortTerm[] = childRooted
      ? isChildColumn
        ? [
            { column: sortColumn, direction: resolvedQuery.sortOrder },
            { column: 'id', direction: 'desc' },
          ]
        : [{ column: 'id', direction: 'desc' }]
      : isBaseColumn
        ? [
            { column: sortColumn, direction: resolvedQuery.sortOrder },
            { column: 'id', direction: 'desc' },
          ]
<%_ if (_sortTimestamps) { _%>
        : [
            { column: 'createdAt', direction: 'desc' },
            { column: 'id', direction: 'desc' },
          ];
<%_ } else { _%>
        : [{ column: 'id', direction: 'desc' }];
<%_ } _%>
<%_ } else { _%>
    // `hasColumn` — the repository's own column test (an own-key check, so
    // `?sort_by=to_string` is unknown, not `Object.prototype.toString`).
    const isKnownColumn = <%- _sortable(_sortTable, hiddenColumns.own, _query) %>;
    if (<%= _query %>?.sort_by && !isKnownColumn<% if (_cf) { %> && fieldValue === undefined<% } %>) throw unknownSortColumn(<%= _query %>.sort_by, '<%= entityName %>');
<%_ if (_cf) { _%>
    const sortTerms: RuntimeSortTerm[] = fieldValue !== undefined
      ? [
          { value: fieldValue, direction: resolvedQuery.sortOrder },
          { column: 'id', direction: 'desc' },
        ]
      : isKnownColumn
<%_ } else { _%>
    const sortTerms: RuntimeSortTerm[] = isKnownColumn
<%_ } _%>
      ? [
          { column: sortColumn, direction: resolvedQuery.sortOrder },
          { column: 'id', direction: 'desc' },
        ]
<%_ if (_sortTimestamps) { _%>
      : [
          { column: 'createdAt', direction: 'desc' },
          { column: 'id', direction: 'desc' },
        ];
<%_ } else { _%>
      : [{ column: 'id', direction: 'desc' }];
<%_ } _%>
<%_ } _%>

    // The ListQuery owns only pagination + sort; filtering is the caller's
    // `where` (undefined = unfiltered). The same `where` goes to both the list
    // and the count, so `total`/`pageCount` describe the filtered set.

<%_ if (_sortTimestamps) { _%>
    // KEYSET SEAM (deferred — v1 fetches by offset). When the keyset upgrade
    // lands, branch here on `resolvedQuery.cursor`: decode it and fetch by
    // `WHERE (created_at, id) < (cursorCreatedAt, cursorId)` LIMIT pageSize,
    // dropping the offset. The envelope + nextCursor below are unchanged.
<%_ } else { _%>
    // No KEYSET SEAM here: the cursor codec encodes `(created_at, id)` and this
    // entity has no `created_at`, so `computeNextCursor` yields null and there
    // is nothing to seek from. Offset paging is the whole story until the YAML
    // adds the `timestamps` behavior.
<%_ } _%>
<%_ if (_child) { _%>
    if (childRooted) {
      const [childRows, childTotal] = await Promise.all([
        this.repository.<%= m.delegatesTo.method %>({
          where: whereClause,
          limit: resolvedQuery.pageSize,
          offset: resolvedQuery.offset,
          sort: sortTerms,
          // The one cast: the typed `with` of a child read cannot name the base relation (it is not an include).
          with: { ...includeTree, <%= familyChild.relKey %>: true as const } as never,
        }),
        this.repository.<%= _count.name %>(whereClause),
      ]);
      const flatChildRows = (childRows as unknown as globalThis.Array<globalThis.Record<string, unknown>>).map(
        (row) => flattenBase(row as never, '<%= familyChild.relKey %>'),
      ) as unknown as Array<<%= E %>Flat<TWith>>;
      return buildPage(flatChildRows, childTotal, resolvedQuery);
    }
    const [pageRows, rowTotal] = await Promise.all([
      this.repository.<%= _repoKind('list_flat').name %><TWith>(
        { limit: resolvedQuery.pageSize, offset: resolvedQuery.offset, sort: sortTerms },
        includeTree === undefined ? undefined : { with: includeTree },
      ),
      this.repository.<%= _repoKind('count_flat').name %>(),
    ]);

<%_ } else { _%>
    const [pageRows, rowTotal] = await Promise.all([
      // As in `<%= apiSurface.service.methods.find((x) => x.kind === 'get').name %>`: the rows are typed by the read options that produced them.
      this.repository.<%= m.delegatesTo.method %>({
        where: whereClause,
        limit: resolvedQuery.pageSize,
        offset: resolvedQuery.offset,
        sort: sortTerms,
        ...readShape,
      } as never) as unknown as Promise<Array<<%= E %>ResultOfRead<R>>>,
      this.repository.<%= _count.name %>(whereClause),
    ]);

<%_ } _%>
    return buildPage(pageRows, rowTotal, resolvedQuery);
  }
<%_ } else { _%>
<%_ const [_in, _opts] = m.params.map((p) => p.name); _%>

  /**
<%_ if (_filtersByColumn) { _%>
   * Filtered search — generated from the `queries: - name: search` block.
<%_ } else { _%>
   * Search by custom fields (`custom_fields:`).
<%_ } _%>
   *
<%_ if (_cf) { _%>
   * Every custom field is a filter too, under `fields`, by its key.
   *
<%_ } _%>
<%_ if (_filtersByColumn) { _%>
   * A search is the list with a `where`: it ANDs the declared filters<% if (searchQuery.searchField) { %>
   * (and an ilike on `<%= searchQuery.searchField %>`)<% } %> and pages through `<%= m.delegatesTo.method %>`,
   * so paging, sort and the `Page<T>` envelope are the list endpoint's own (#744).
<%_ } else { _%>
   * It pages through `<%= m.delegatesTo.method %>`, so paging, sort and the `Page<T>` envelope are the list endpoint's own (#744).
<%_ } _%>
<%_ if (_child) { _%>
   * `include` is the typed include tree, as `<%= m.delegatesTo.method %>` takes it.
   */
  async <%= m.name %><TWith extends <%= E %>Include & { <%= familyChild.relKey %>?: never }<%- serviceAccess.readApart %> = <%= E %>NoInclude>(
    <%= _in %>: <%= searchQuery.inputTypeName %>,
    <%= _opts %>: { include?: TWith } = {},
  ): Promise<RuntimePage<<%= E %>Flat<TWith>>> {
<%- _asks(m) -%>
<%_ } else { _%>
   * With no `read`, each row is the `http.summary`, as `<%= m.delegatesTo.method %>`'s is.
   */
  async <%= m.name %><R extends <%= E %>ReadOptions = typeof <%= shapes.shapesConst %>.http.summary>(
    <%= _in %>: <%= searchQuery.inputTypeName %>,
    <%= _opts %>: { read?: R } = {},
  ): Promise<RuntimePage<<%= E %>ResultOfRead<R>>> {
<%- _asks(m) -%>
<%_ } _%>
<%_ if (!_filtersByColumn) { _%>
    return this.<%= m.delegatesTo.method %>(<%= _in %>, { ...<%= _opts %>, fields: <%= _in %>.fields });
  }
<%_ } else { _%>
    // A ROW FILTER, not a rendered SQL: the list renders it against the table
    // handle its executing path holds — the aliased root on the relational path
    // (READ-1 §4). Built from `t`, never from the imported table.
    const rowFilter = (t: typeof <%= entityNamePlural %>): SQL | undefined => {
      // Every filter that is given is applied, 0 and empty text included: only `undefined` means there is none.
      const whereTerms: SQL[] = [];
<%_ searchQuery.filters.forEach((f) => { _%>
      if (<%= _in %>.<%= f.camelName %> !== undefined) whereTerms.push(<%= f.ordered ? 'columnFilter' : 'eq' %>(t.<%= f.camelName %>, <%= _in %>.<%= f.camelName %>));
<%_ }) _%>
<%_ if (searchQuery.searchField) { _%>
      if (<%= _in %>.search) whereTerms.push(ilike(t.<%= searchQuery.searchFieldCamel %>, `%${<%= _in %>.search}%`));
<%_ } _%>

      return and(...whereTerms);
    };

    // No declared filter set = no `where`. A row filter that happens to render to nothing is still a defined
    // closure, and a child's list routes on whether a `where` is present (RFC-0006 §8): an empty search must read
    // as the plain list, with its default order, not as a filtered one.
    const hasFilter = [
<%_ searchQuery.filters.forEach((f) => { _%>
      <%= _in %>.<%= f.camelName %> !== undefined,
<%_ }) _%>
<%_ if (searchQuery.searchField) { _%>
      globalThis.Boolean(<%= _in %>.search),
<%_ } _%>
    ].some(globalThis.Boolean);

    return this.<%= m.delegatesTo.method %>(<%= _in %>, { ...<%= _opts %>, ...(hasFilter ? { where: rowFilter } : {})<% if (_cf) { %>, fields: <%= _in %>.fields<% } %> });
  }
<%_ } _%>
<%_ } _%>
<%_ if (_last) { _%>

<%_ } _%>
<%_ } else if (m.kind === 'finder') { _%>
<%_ if (_first) { _%>
  // ═══════════════════════════════════════════════════════════════════════
  // Declarative queries (from queries: block in entity YAML)
  // Pass-through to repository — keeps use-cases on the service layer so
  // cross-cutting concerns (analytics, events) stay uniform.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_
// The `by:` columns are the parameters that bind a field; their TS types come
// from `queryTypes`, in the same order.
const _t = queryTypes[m.name];
const _cols = m.params.filter((p) => p.field !== undefined);
const _sig = _cols.map((p, i) => `${p.name}: ${_t.params[i].tsType}`).join(', ');
const _args = _cols.map((p) => p.name).join(', ');
_%>
<%_ if (_calleeKind(m) === 'finder_projection') { _%>

  async <%= m.name %>(<%- _sig %>): Promise<<%- _t.returnType %>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %>(<%= _args %>);
  }
<%_ } else { _%>
<%_ const _opts = m.params[m.params.length - 1].name; _%>

  async <%= m.name %><%- _readGenerics %>(
    <%- _sig %>,
    <%= _opts %>?: <%- _readOpts %>,
  ): Promise<<%- m.returns === 'one' ? `${_readResult} | null` : `Array<${_readResult}>` %>> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %><%- _readArgs %>(<%= _args %>, <%= _opts %>);
  }
<%_ } _%>
<%_ if (_last) { _%>

<%_ } _%>
<%_ } else if (m.kind === 'capability_forwarder') { _%>
<%_ /* ADR-041 — capability forwarders. A capability's methods live on the
      repository (its mixin put them there); the service exposes the vocabulary
      the capability declared in `forwarderMethods`. Signatures are derived from
      the repository method, never re-declared (charter I1), and the forwarder is
      deliberately NOT `async`: `ReturnType<…>` is whatever the capability
      method returns, and `async` would require it to be a Promise. */ _%>
<%_ if (_first) { _%>
  // ═══════════════════════════════════════════════════════════════════════
  // Capability forwarders (ADR-041)
  // Pass-through to the repository, where the capability's mixin lives.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ const _callee = m.delegatesTo.method; _%>

  /** Contributed by the `<%= m.origin.capability %>` capability. */
  <%= m.name %>(
    <%= m.params[0].name %>: globalThis.Parameters<<%= classNames.repository %>['<%= _callee %>']>
  ): globalThis.ReturnType<<%= classNames.repository %>['<%= _callee %>']> {
<%- _asks(m) -%>
    return this.repository.<%= _callee %>(<%= m.params[0].name %>);
  }
<%_ } else if (m.kind.startsWith('junction_')) { _%>
<%_ /* JUNC-0 (#678) — junction fan-out, mirrored on both parents (CGP-60;
      docs/relationship-pattern-audit.md §1). Rendered here from the junction
      YAML set, so re-running `entity new` or `junction new` in any order gives
      the same file. `forwardRef` resolves the parent ↔ junction module cycle.
      The junction's own facts (service class + property, link and row types,
      the counterparty type) are the fan-out block's; the names are the
      derivation's. */ _%>
<%_ if (_first) { _%>
<%_ /* the queries block ends on a blank line; the forwarder block does not */ _%>
<%_ if (_prev === 'capability_forwarder') { _%>

<%_ } _%>
  // ═══════════════════════════════════════════════════════════════════════
  // Junction fan-out (CGP-60)
  // Delegates to each junction's service; the same association is mirrored
  // on the other parent.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ const fan = junctionFanOut.find((f) => f.junction.name === m.delegatesTo.entity); _%>
<%_ const j = fan.junction; _%>
<%_ const _self = m.params[0].name; _%>
<%_ /* The junction's own methods take (left id, right id); this side's id is the first parameter. */ _%>
<%_ const _pair = m.params.length > 1 ? (fan.side === 'left' ? `${_self}, ${m.params[1].name}` : `${m.params[1].name}, ${_self}`) : null; _%>
<%_ if (m.kind === 'junction_attach') { _%>

  // <%= j.name %> — <%= fan.side %> side, fan-out to <%= fan.counterpartyPascal %>
<%_ if (!patternStackWiring) { _%>
  @Inject(forwardRef(() => <%= j.serviceClass %>))
  private readonly <%= j.serviceProperty %>!: <%= j.serviceClass %>;
<%_ } _%>

  async <%= m.name %>(
    <%= _self %>: string,
    <%= m.params[1].name %>: string,
    <%= m.params[2].name %><%= fan.linkRequired ? '' : '?' %>: <%= j.linkInputType %>,
    <%= m.params[3].name %>?: DrizzleTx,
  ): Promise<<%= j.entityClass %>> {
<%- _asks(m) -%>
    return this.<%= j.serviceProperty %>.<%= m.delegatesTo.method %>(<%= _pair %>, <%= m.params[2].name %>, <%= m.params[3].name %>);
  }
<%_ } else if (m.kind === 'junction_detach' || m.kind === 'junction_set_primary') { _%>

  async <%= m.name %>(
    <%= _self %>: string,
    <%= m.params[1].name %>: string,
    <%= m.params[2].name %>?: DrizzleTx,
  ): Promise<void> {
<%- _asks(m) -%>
    return this.<%= j.serviceProperty %>.<%= m.delegatesTo.method %>(<%= _pair %>, <%= m.params[2].name %>);
  }
<%_ } else if (m.kind === 'junction_list') { _%>

  async <%= m.name %>(
    <%= _self %>: string,
    <%= m.params[1].name %>?: { cursor?: string; limit?: number },
  ): Promise<Array<{ entity: <%= fan.counterpartyPascal %>; link: <%= j.entityClass %> }>> {
<%- _asks(m) -%>
    return this.<%= j.serviceProperty %>.<%= m.delegatesTo.method %>('<%= fan.side %>', <%= _self %>, <%= m.params[1].name %>) as Promise<
      Array<{ entity: <%= fan.counterpartyPascal %>; link: <%= j.entityClass %> }>
    >;
  }
<%_ } _%>
<%_ } else if (m.kind === 'eav_write') { _%>
<%_ const [_type, _eid, _uid, _fields, _tx] = m.params.map((p) => p.name); _%>

  /**
   * EAV compound write (task #23) — upserts a bag of dynamic fields onto
   * an owning entity in a single transaction. Resolves field keys to
   * definition ids internally (by reading <%= eavDefinitionPascal %>Repository),
   * so use-cases inject only this service. Unknown keys are skipped; the
   * caller is expected to have created the definitions first (auto-create
   * is a later step).
   */
  async <%= m.name %>(
    <%= _type %>: string,
    <%= _eid %>: string,
    <%= _uid %>: string,
    <%= _fields %>: globalThis.Record<string, unknown>,
    <%= _tx %>?: DrizzleTx,
  ): Promise<void> {
<%- _asks(m) -%>
    if (!<%= _fields %> || globalThis.Object.keys(<%= _fields %>).length === 0) return;
    // On the caller's transaction: a second connection while it holds one can stop a small pool.
    const allDefs = await this.<%= eavDefinitionRepoProperty %>.list(undefined, <%= _tx %>);
    const defs = allDefs.filter((d) => (d as any).entityType === <%= _type %>);
    const defIdByKey = new globalThis.Map(defs.map((d) => [d.key, d.id]));
    const rows = toEavRows(<%= _eid %>, <%= _type %>, <%= _uid %>, <%= _fields %>, defIdByKey);
    if (rows.length === 0) return;
    await this.repository.<%= m.delegatesTo.method %>(rows as Array<globalThis.Partial<<%= classNames.entity %>>>, <%= _tx %>);
  }
<%_ } else if (m.kind === 'custom_fields') { _%>

  /** The custom fields this <%= entityName %>'s tenant has now, each with its type and options (`custom_fields:`). Refused inside `withAllTenants()`. */
  async <%= m.name %>(): Promise<RuntimeCustomFieldDescription[]> {
<%- _asks(m) -%>
    return this.repository.<%= m.delegatesTo.method %>();
  }
<%_ } else if (m.kind === 'eav_ask') { _%>

  /**
   * Asks for what `<%= _methods.find((w) => w.kind === 'eav_write').name %>` asks, and writes nothing. For a caller that saves
   * something else first: a refusal after that would leave its event out, on a bus that isn't part of the transaction.
   */
  <%= m.name %>(): void {
<%- _asks(m) -%>
  }
<%_ } else if (m.kind === 'eav_read') { _%>
<%_ const _callee = _calleeKind(m); _%>
<%_ if (_callee === 'find_by_id') { _%>
<%_ const _id = m.params[0].name; _%>

  /**
   * EAV paired read (ADR-13): fetch the entity and merge dynamic `field_values`
   * into a single `fields` bag. FieldValueService owns the FieldDefinition
   * lookup internally. Use this for frontend detail views, LLM context,
   * exports. An API read (LAYER-2): a missing row throws.
   */
  async <%= m.name %>(
    <%= _id %>: string,
  ): Promise<<%= classNames.entity %> & { fields: globalThis.Record<string, unknown> }> {
<%- _asks(m) -%>
    const entity = await this.repository.<%= m.delegatesTo.method %>(<%= _id %>);
    if (!entity) throw this.notFound(<%= _id %>);
    const fields = await this.fieldValues.findMergedByEntity('<%= entityName %>', <%= _id %>);
    return { ...entity, fields };
  }
<%_ } else if (_callee === 'list') { _%>

  /**
   * EAV paired read (ADR-13): list variant. Fetches all entities then merges
   * each one's EAV fields via FieldValueService. Acceptable for modest result
   * sets; page externally for large collections.
   */
  async <%= m.name %>(): Promise<Array<<%= classNames.entity %> & { fields: globalThis.Record<string, unknown> }>> {
<%- _asks(m) -%>
    const entities = await this.repository.<%= m.delegatesTo.method %>();
    if (entities.length === 0) return [];
    return Promise.all(
      entities.map(async (entity) => {
        const fields = await this.fieldValues.findMergedByEntity('<%= entityName %>', entity.id);
        return { ...entity, fields };
      }),
    );
  }
<%_ } else { _%>
<%_ /* The value table's merged read: its callee is the Metadata repository's
      `findByEntityIdAndType`, not a method this template generates. */ _%>
<%_ const [_type, _eid] = m.params.map((p) => p.name); _%>

  /**
   * EAV paired read (task #23) — returns the current merged `{ key: value }`
   * bag for one owning entity. Resolves definition ids to keys internally.
   */
  async <%= m.name %>(
    <%= _type %>: string,
    <%= _eid %>: string,
  ): Promise<globalThis.Record<string, unknown>> {
<%- _asks(m) -%>
    const [rows, allDefs] = await Promise.all([
      this.repository.<%= m.delegatesTo.method %>(<%= _eid %>, <%= _type %>),
      this.<%= eavDefinitionRepoProperty %>.list(),
    ]);
    const defs = allDefs.filter((d) => (d as any).entityType === <%= _type %>);
    const defsById = new globalThis.Map(defs.map((d) => [d.id, { key: d.key }]));
    return mergeEavRows(rows as any, defsById);
  }
<%_ } _%>
<%_ } _%>
<%_ if (_last && _group(m) === 'read') { _%>

<%_ if (!apiSurface.lifecycleEventsDisabledBy) { _%>
  // BaseService records each write's lifecycle events (created/updated/deleted +
  // per-field changes) in the write's transaction, when the events subsystem is
  // installed.
  //
<%_ } _%>
  // Inherited from <%= serviceBaseClass %>:
<%_ /* The pattern's declared lines, verbatim — the derivation lists the
      inherited methods by name, not the lines a pattern groups them into. */ _%>
<%_ serviceInheritedMethods.forEach(line => { _%>
  //   <%= line %>
<%_ }) _%>

<%_ } _%>
<%_ }) _%>
}
<% if (appServiceBase) { -%>

// <%= serviceBaseClass %> is this app's own: with one of the write bodies public there, this doesn't compile, and says which.
true satisfies KeepsProtected<<%= classNames.service %>>;
<% } -%>
