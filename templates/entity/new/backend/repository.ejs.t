---
to: "<%= outputPaths.repository %>"
force: true
---
<%- generatedBanner %>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject } from '@nestjs/common';
<% } -%>
<%_
// ADR-046 — this template PRINTS the repository's methods. Which methods exist,
// what each is called and its parameter names come from `apiSurface`
// (`src/derived/api/`), including the `queries:` × `belongs_to` precedence (a
// plain finder and an FK finder resolving to one name emit once). The TS text
// beside them comes from `queryTypes`, keyed by the derived name (PLAN §4.3).
const _methods = apiSurface.repository.methods.filter((m) => m.emitted);
// READ-1: a plain ordered finder now orders through RQBv2's `orderBy` object, so
// `asc`/`desc` are needed only by an ordered `via:` / `select:` finder.
const _needsOrderFns = _methods.some((m) => m.kind === 'finder_projection' && m.order);
const _firstFkFinder = _methods.find((m) => m.kind === 'fk_finder');
const E = classNames.entity;
// READ-1 §2.3 — the generic parameters, options and result of every shaped read.
// `with` exists only where REL-2 §2.5 allows it; `columns` everywhere.
// `with` first, `columns` second — everywhere, the order `<Entity>Result` takes,
// so REL-2's `<Entity>Result<W>` keeps its meaning.
// FIELDS-2: a read may ask for the custom fields too, and its result says whether it did.
const _cf = customFieldStore;
const _withFields = (generics) => (_cf ? generics.replace(/>$/, ', X extends RuntimeReadsCustomFields | undefined = undefined>') : generics);
const _typedInclude = apiSurface.repository.typedInclude;
const _readGenerics = _withFields(_typedInclude
  ? `<W extends ${E}Include = ${E}NoInclude, C extends ${E}Columns | undefined = undefined>`
  : `<C extends ${E}Columns | undefined = undefined>`);
const _readOpts = (_typedInclude ? 'ReadOptions<W, C>' : 'ReadOptions<never, C>') + (_cf ? ' & { extras?: X }' : '');
const _plainResult = _typedInclude ? `${E}Result<W, C>` : `${E}Result<${E}NoInclude, C>`;
const _readResult = _cf ? `(${_plainResult} & RuntimeFieldsRead<X>)` : _plainResult;
const _alsoReads = (opts) => (_typedInclude ? `\n      with: ${opts}?.with,` : '') + (_cf ? `\n      extras: ${opts}?.extras,` : '');
const _withLine = _alsoReads('opts');
// A `list` that can ask for `with` or `extras` picks a far page's ids first (`BaseRepository.pageByIds`).
const _pagedByIds = !!(_typedInclude || _cf);
// RFC-0006 (#875) S3 — the read half of a joined-table family. Which reads exist is the derivation's call
// (`with_base` / `all_kinds` / `kind_by_id` / `list_kind` / `count_kind` / `orphans` entries); the facts the bodies print (the base edge, the kind column and
// its child keys) come from `familyChild` / `familyBase`.
const _ACROSS = ['all_kinds', 'kind_by_id', 'list_kind', 'count_kind'];
const _isAcross = (m) => _ACROSS.includes(m.kind);
const _isRead = (m) => m.kind === 'count' || m.kind === 'with_base' || m.kind === 'list_flat' || m.kind === 'count_flat' || _isAcross(m) || m.kind === 'orphans';
// The write kinds (S4) close the same run: the `queries:` banner comes after the last of them.
const _PAIR = ['pair_create', 'pair_update', 'pair_delete', 'pair_restore', 'find_for_write'];
const _isPair = (m) => _PAIR.includes(m.kind);
const _isFieldWrite = (m) => m.kind === 'fields_create' || m.kind === 'fields_update' || m.kind === 'fields_find_for_write' || m.kind === 'fields_describe' || m.kind === 'fields_search' || m.kind === 'definition_update';
const _isWrite = (m) => _isPair(m) || _isFieldWrite(m) || m.kind === 'kind_guard' || m.kind === 'create_guard' || m.kind === 'upsert_own' || m.kind === 'upsert_through_base' || m.kind === 'version_operation';
const _child = _methods.some((m) => m.kind === 'with_base') ? familyChild : null;
// HTTP-1: a row an include adds holds what that entity's own answer does, so its type says a column may be missing.
const _included = apiSurface.http.includeRoutes.length > 0;
const _base = _methods.some(_isAcross) ? familyBase : null;
const _listName = _methods.find((x) => x.kind === 'list').name;
const _findByIdName = _methods.find((x) => x.kind === 'find_by_id').name;
const _C = familyConstName;
const _H = familyHelperName;
// RFC-0006 (#875) S4 — the write half. Which writes exist is the derivation's call (`pair_create` / `pair_update` / `pair_delete` /
// `kind_guard` / `upsert_own` / `upsert_through_base` entries): a child writes both rows, a base refuses to change a row's kind, an entity with a natural key
// upserts. `matchFills`: columns this table derives from a parent row; `naturalKey`: the key it conflicts on.
const _derived = matchFills.length > 0;
// The derived-column hook prints right after the last read, before the first write.
const _lastRead = _methods.reduce((last, m, k) => (_isRead(m) ? k : last), -1);
if (_derived && _lastRead < 0) throw new Error(`[codegen] '${entityName}': a table with \`match:\` columns and no read method`);
const _pairWrite = _methods.some(_isPair);
// A child's upsert goes through its base's natural key; an entity's own is its declared index — the derivation says which.
const _upsert = _methods.some((m) => m.kind === 'upsert_own');
const _childUpsert = _methods.some((m) => m.kind === 'upsert_through_base');
// A base refuses a `kind` change even when every kind is base-only (no child table).
const _baseWrites = _methods.some((m) => m.kind === 'kind_guard');
// A base with a child table refuses a write that names a kind owned by a child (the one owner of `KindRequiresChildError`, D16).
const _createGuard = _methods.some((m) => m.kind === 'create_guard');
const _discProp = familyBase ? familyBase.discriminatorProp : null;
// USER-1: an entity that is a part names an owner its caller can read. The base class checks it in `create`, `update` and
// `upsertRows`; the pair writes this file prints check it themselves. So does a reference of its own (REF-2).
const _checksOwn = !!(followedScopes?.ownerScope || references);
const _ownerCheck = (values, tx, opts) =>
  _checksOwn ? `    await this.assertFollowedReadable(${values}, ${tx}${opts ? `, ${opts}` : ''});\n` : '';
// The upserts' only: they find a part whatever became of its owner.
const _LIFECYCLE_OFF = '{ lifecycle: false }';
// UPSERT-1: every upsert names one of the table's own uniques, printed as the runtime's `ConflictKey`.
const _key = (k) =>
  `{ conflictTarget: [${k.conflictTarget.map((name) => `'${name}'`).join(', ')}]` +
  `${k.noTenantIndex ? ', noTenantIndex: true' : ''}${k.emptyValuesEqual ? ', emptyValuesEqual: true' : ''} }`;
// A repository that inherits `upsertMany` (its pattern lists it) says which uniques a caller may name, and on a base
// which kinds it may not write.
const _batchUpsert = apiSurface.repository.methods.some((m) => m.name === 'upsertMany');
// `insert_only` refuses the whole batch upsert, so it names none.
const _uniqueKeys = _batchUpsert && !insertOnly ? uniqueKeys : [];
// Every drizzle-orm name this file imports, in ONE set printed as ONE import (a second import of a name is TS2300).
const _orm = [...new Set([
  'eq', 'inArray',
  ...(hasMultiFieldQuery || _base || (_childUpsert && scopeHasUserAxis) ? ['and'] : []),
  ...(_needsOrderFns ? ['desc', 'asc'] : []),
  ...(_base ? ['notExists', 'or'] : []),
  ...(_base || _childUpsert ? ['sql'] : []),
  ...(_child ? ['getTableColumns'] : []),
])];
// The runtime helpers the write half calls, merged with the read half's into ONE import.
const _inhValues = [...new Set([
  ...(_pairWrite ? ['flattenBase', 'inSavepointAgain', 'inTransactionAgain', 'KindImmutableError', 'KindMismatchError', 'PAIR_WRITE', 'splitByOwner'] : []),
  ...(_childUpsert ? ['inSavepointAgain', 'OutOfScopeWriteError', 'PAIR_TOUCH', 'PAIR_WRITE'] : []),
  ...(_createGuard ? ['assertBaseOnlyKind'] : []),
  // `upsertByNaturalKey` asks whether a child wants the base row written whatever.
  ...(_createGuard && _upsert ? ['PAIR_TOUCH'] : []),
  ...(_base ? ['asKind', 'flattenBase'] : []),
  ...(_baseWrites ? ['KindImmutableError'] : []),
  ...(_derived ? ['fillDerivedColumns'] : []),
  // UNIQUE-1: a `unique: true` finder reads two rows and refuses the second.
  ...(_methods.some((m) => (m.kind === 'finder' || m.kind === 'finder_projection') && m.unique) ? ['atMostOne'] : []),
])].sort((a, b) => a.localeCompare(b, 'en'));
const _inhTypes = [...(_child || _base ? ['Flattened'] : []), ...(_createGuard ? ['PairWrite'] : []), ...(_derived ? ['DerivedColumn'] : [])].sort();
// VERSION-1 — the operations on a version (`version_operation` entries), forwarded to the runtime's `VersionOperations`.
const _versionOps = _methods.filter((m) => m.kind === 'version_operation');
const _needsTx = _methods.some((m) => m.kind === 'list') || eavValueTable || hasIntegrationSurface || _child || _baseWrites || _createGuard || _upsert || customFieldStore !== null || _methods.some((m) => m.kind === 'definition_update') || _versionOps.length > 0;
// Parent tables a derived column is read from, not already imported by the entity / family blocks.
const _tableAlready = new Set([entityNamePlural, ...(_child ? [_child.baseTable] : []), ...(_base ? _base.children.map((c) => c.plural) : [])]);
const _parentImports = [...new Map(matchFills.flatMap((f) => f.sources).filter((x) => !_tableAlready.has(x.parentTable)).map((x) => [x.parentTable, x])).values()];
// The tables an integration resolver names itself (`via`), not already imported above (an Integrated base can resolve on
// its own table, through its own child): one import per table.
const _integrationImports = integrationParentTableImports.filter(
  (imp) => !_tableAlready.has(imp.table) && !_parentImports.some((p) => p.parentTable === imp.table),
);
_%>
<%# READ-1: `eq` / `inArray` are unconditional — `findById` / `findByIds` use them. %>
import { <%- _orm.join(', ') %> } from 'drizzle-orm';
<% if (!patternStackWiring) { -%>
import { DRIZZLE } from '<%= drizzleTokenImport %>';
<% } -%>
import type { DrizzleClient<% if (_needsTx) { %>, DrizzleTx<% } %> } from '<%= drizzleTypeImport %>';
// REL-2 (#587): the generated relation graph. `Relations` binds the repository's
// third type parameter; `IncludeOf`/`ResultOf` are what make a `with` include
// typed. Generated code reaching a generated manifest — the runtime package never
// sees it (REL-1 §4).
import type { ColumnsOf, IncludeOf, Relations, ResultOf } from '<%= relationsImport %>';
<%_ if (followedScopes) { _%>
// The rows this one follows (a child's base, a part's owner, a child's owner<% if (followedScopes.seenThrough) { %>, a person's memberships<% } %>), printed once in the manifest's scope constant.
import { <%= followedScopes.scopeConst %> } from '<%= relationsImport %>';
<%_ } _%>
<%_ if (references) { _%>
// The keys a write of this table may name only for a row its writer can read (REF-2).
import { <%= references %> } from '<%= relationsImport %>';
<%_ } _%>
<%_ if (versionTree) { _%>
// The version this row <%= versionTree.isVersion ? 'is' : 'is under' %>, and everything under it: a write to a frozen one is refused (VERSION-1).
import { <%= versionTree.treeConst %> } from '<%= relationsImport %>';
<%_ } _%>
<%_ // The manifest's maps: SCOPES gives a delete's walk its tables (FAM-1), and a synced row's parents their table and scope.
const _manifestMaps = [
  ...(walksCascades ? ['CASCADES'] : []),
  ...(walksCascades || integrationFkResolvers.some((fk) => fk.ref !== null) ? ['SCOPES'] : []),
]; _%>
<%_ if (_manifestMaps.length > 0) { _%>
import { <%= _manifestMaps.join(', ') %> } from '<%= relationsImport %>';
<%_ } _%>
<%_ if (composedBaseClass) { _%>
import { <%= composedBaseClass %> } from '<%= composedBaseImport %>';
<%_ } else { _%>
import { <%= repositoryBaseSpecifier %> } from '<%= repositoryBaseImport %>';
<%_ capabilityMixins.forEach((cap) => { _%>
import { <%= cap.mixin %> } from '<%= cap.importPath %>';
<%_ }) _%>
<%_ } _%>
<% if (hasIntegrationSurface) { -%>
import type { IntegrationUpsertConfig } from '<%= integrationUpsertConfigImport %>';
<% } -%>
import type { <% if (hasTimestamps || hasSoftDelete || hasUserTracking || scopeTenantScoped || followedScopes || references || versionTree || insertOnly || numbered) { %>BehaviorConfig, <% } %>ListOptions, ReadOptions, RowFilter } from '<%= baseRepositoryImport %>';
<% if (_inhValues.length > 0) { -%>
import { <%- [..._inhValues, ..._inhTypes.map((t) => `type ${t}`)].join(', ') %> } from '<%= inheritanceImport %>';
<% } -%>
<% if (_child || _versionOps.some((m) => m.returns === 'swap')) { -%>
import type { <%= _child ? 'ChangeById' : 'VersionSwap' %> } from '<%= versionsImport %>';
<% } -%>
<% if (_methods.some((m) => m.kind === 'definition_update')) { -%>
import { explainTypeChange } from '<%= customFieldsImport %>';
<% } -%>
<% if (_cf) { -%>
import { CustomFieldStore, type CustomFieldDescription as RuntimeCustomFieldDescription, type CustomFieldInputs as RuntimeCustomFieldInputs, type CustomFieldSearch as RuntimeCustomFieldSearch, type CustomFieldsFound as RuntimeCustomFieldsFound, type FieldsRead as RuntimeFieldsRead, type ReadsCustomFields as RuntimeReadsCustomFields, type WithCustomFields as RuntimeWithCustomFields<% if (_upsert) { %>, refuseCustomFields<% } %> } from '<%= customFieldsImport %>';
import { <%= _cf.tablesConst %> } from './<%= entityFileStem %>.field-values';
<% } -%>
<% if (eavEnabled) { -%>
import { FieldValueService } from '<%= eavFieldValueImportDir %>/<%= eavFieldValueStem %>.service';
<% } -%>
import { <%= entityNamePlural %>, type <%= classNames.entity %> } from './<%= entityFileStem %>.entity';
<%_ if (!_child) { _%>
// SHAPES-1: type-only, for the HTTP result types below (the shapes file imports this one's types back, types only).
import type { <%= shapes.shapesConst %>, <%= classNames.entity %>ResultOfRead } from './<%= entityFileStem %>.shapes';
<%_ } _%>
<%_ const _outputTypes = _included ? ['IncludedOf as RuntimeIncludedOf'] : []; _%>
<%_ if (_outputTypes.length > 0) { _%>
import type { <%= _outputTypes.join(', ') %> } from '<%= outputImport %>';
<%_ } _%>
<%_ if (_child && answers.picks) { _%>
import type { Public<%= classNames.entity %> as RuntimePublicRow } from '<%= publicImport %>';
<%_ } _%>
<%_ if (_child) { _%>
import { <%= _child.baseTable %>, type <%= _child.baseClass %> } from '<%= _child.baseImportPath %>';
import { <%= _child.baseRepositoryClass %> } from '<%= _child.baseRepositoryImportPath %>';
<%_ } _%>
<%_ _parentImports.forEach((imp) => { _%>
import { <%= imp.parentTable %> } from '<%= imp.parentImportPath %>';
<%_ }) _%>
<%_ if (_base) { _%>
<%_ _base.children.forEach((c) => { _%>
import { <%= c.plural %>, type <%= c.className %> } from '<%= c.entityImportPath %>';
<%_ }) _%>
<%_ } _%>
<%_ capabilityConfigImports.forEach((imp) => { _%>
import { <%= imp.name %> } from '<%= imp.importPath %>';
<%_ }) _%>
<%_ if (hasIntegrationSurface) { _%>
<%_ _integrationImports.forEach((imp) => { _%>
import { <%= imp.table %> } from '<%= imp.importPath %>';
<%_ }); _%>
<%_ } _%>
<%_ if (hasIntegrationSurface) { _%>

/**
 * Canonical fields a integrated <%= entityName %> write carries (#374). Copy-through
 * columns are typed from the entity; each FK is named by its parent's external
 * id and resolved <%= integrationFkResolvers.length > 0 ? 'in integrationUpsertOne' : 'as configured' %>. Provider/providerMetadata are persistence
 * seam, not carried here.
<%_ if (integrationLocalFks.length > 0) { _%>
 * A parent that is not integrated (<%= integrationLocalFks.map((fk) => fk.column).join(', ') %>) is named by its local
 * id, the FK column itself, written as given.
<%_ } _%>
 */
export interface <%= classNames.entity %>IntegrationWrite {
  readonly externalId: string;
<%_ integrationWriteFields.forEach((f) => { _%>
  readonly <%= f.camelName %>: <%- f.tsType %>;
<%_ }); _%>
<%_ integrationWriteFkFields.forEach((f) => { _%>
  readonly <%= f.name %>?: <%- f.tsType %>;
<%_ }); _%>
  /** Flat custom-field bag (EAV). */
  readonly fields?: globalThis.Record<string, unknown>;
}

/**
 * Canonical-projected view of a <%= entityName %> row, keyed for the integration differ
 * (#374). external_id_tracking columns (provider/providerMetadata) are OMITTED;
 * externalId is kept.
 */
export interface <%= classNames.entity %>IntegrationProjection {
<%_ integrationProjectionFields.forEach((f) => { _%>
  readonly <%= f.camelName %>: <%- f.tsType %>;
<%_ }); _%>
}
<%_ } _%>

<%_ if (_cf) { _%>
/** What a write of a <%= entityName %> takes: columns of the row, and custom fields by key. One left out stays as it is; `null` clears it. */
export type <%= E %>Write = globalThis.Partial<<%= E %>> & { fields?: RuntimeCustomFieldInputs };

/** The row a write answers with: with every custom field that has a value. */
export type <%= E %>WithFields = RuntimeWithCustomFields<<%= E %>>;

<%_ } _%>
/**
 * The root column mask a <%= entityName %> read may take — `{ id?: boolean; … }`
 * (READ-1 §2.2). Inclusion (`true`s) or exclusion (`false`s); never empty.
 */
export type <%= E %>Columns = ColumnsOf<'<%= entityNamePlural %>'>;

/**
 * The relation keys a <%= entityName %> read may include — the `with` surface of
 * `<%= entityNamePlural %>` in this project's graph.
 *
 * `TWith` / `TColumns` are inferred AT THE CALL SITE. Annotating an include or a
 * mask literal with these types widens it and loses the exact result shape, so
 * hoist one into a `const` WITHOUT a type annotation (or with `as const`).
 */
export type <%= E %>Include = IncludeOf<'<%= entityNamePlural %>'>;

/** The default `TWith` — no include. */
export type <%= E %>NoInclude = globalThis.Record<string, never>;

/**
 * The row a <%= entityName %> read resolves to: each included relation nested
 * exactly as asked, the root narrowed by `TColumns` (`undefined` ⇒ every column).
 * `<%= E %>Result` alone is the plain row; `<%= E %>Result<TWith>` is the row
 * with that include. The mask is SECOND so a one-argument `<%= E %>Result<…>`
 * is always an include, never a mask (READ-1 §2.2).
 */
export type <%= E %>Result<
  TWith extends <%= E %>Include = <%= E %>NoInclude,
  TColumns extends <%= E %>Columns | undefined = undefined,
> = ResultOf<'<%= entityNamePlural %>', TWith, TColumns>;

/**
 * The shape an HTTP read returns: the row, plus any allowlisted relation.
 *
 * The controller merges allowlisted fragments at REQUEST time, so which relations
 * are present is not statically known — one of finitely many literals, but not a
 * single one. So the handler's result type is the widened form: every relation
 * OPTIONAL, the row's own columns required. `<%= classNames.entity %>Result<<%= classNames.entity %>Include>`
 * (the fully-included shape) would be wrong here — it claims every relation is
 * always present, which no single request produces.
 *
 * Internal callers keep the exact inferred type, because `TWith` is inferred at
 * the call site (REL-2 §2.3/§5.2).
<%_ if (_child) { _%>
 *
 * A child's HTTP result is FLAT (RFC-0006 §5): the base's columns are in the body, so the base relation is never an
 * include and never needs an allowlist entry.
<%_ } _%>
 */
<%_ if (_child) { _%>
export type <%= classNames.entity %>ApiResult = <%- answers.type(`${classNames.entity}Flat`) %> &
  <%= _included ? 'RuntimeIncludedOf' : 'globalThis.Partial' %><globalThis.Omit<<%= classNames.entity %>Result<<%= classNames.entity %>Include>, '<%= _child.relKey %>'>>;
<%_ } else { _%>
/*
 * SHAPES-1: the body is the route's default shape (`<%= shapes.shapesConst %>.http.detailed` / `.http.summary`), exact, plus
 * any RELATION an allowlisted `?include=` adds, optional. Only relation keys are added: a column the shape leaves out
 * stays out of the type. A relation the shape already reads keeps the shape's type (an include that widens a
 * reference to the full row returns more than it types, never less).
 */
type <%= classNames.entity %>ApiShape<TShape> = TShape &
  <%= _included ? 'RuntimeIncludedOf' : 'globalThis.Partial' %><
    globalThis.Omit<
      globalThis.Pick<<%= classNames.entity %>Result<<%= classNames.entity %>Include>, keyof <%= classNames.entity %>Include & keyof <%= classNames.entity %>Result<<%= classNames.entity %>Include>>,
      keyof TShape
    >
  >;
export type <%= classNames.entity %>ApiResult = <%= classNames.entity %>ApiShape<
  <%= classNames.entity %>ResultOfRead<typeof <%= shapes.shapesConst %>.http.detailed>
>;
/** A row of the list route's page: the HTTP summary's columns and references, plus any allowlisted relation. */
export type <%= classNames.entity %>ApiSummary = <%= classNames.entity %>ApiShape<
  <%= classNames.entity %>ResultOfRead<typeof <%= shapes.shapesConst %>.http.summary>
>;
<%_ } _%>

<%_ if (_child) { _%>
/**
 * A <%= entityName %> with its base row's columns hoisted to the root (RFC-0006 §3.2) — a projection of ONE
 * read (<%= E %>'s table plus a primary-key join to the base), never a second query path. `columns`, `with`
 * and the scope apply to the read that produced it.
 */
export type <%= E %>Flat<
  TWith extends <%= E %>Include = <%= E %>NoInclude,
  TColumns extends <%= E %>Columns | undefined = undefined,
> = Flattened<
  <%= E %>Result<
    // The default include is `Record<string, never>`: its index signature would make the base key `never` and the whole
    // flat row `never`. Keep the keys the caller named, drop the signature.
    { [K in keyof TWith as string extends K ? never : K]: TWith[K] } & { <%= _child.relKey %>: true },
    TColumns
  >,
  '<%= _child.relKey %>'
>;

/**
 * The flat input of a <%= entityName %> write (RFC-0006 §4.1): the base's columns and this table's, at one level.
 * `<%= _child.discriminatorProp %>` is fixed by the child ('<%= _child.as %>') and is not an input. An update takes the same shape, every key optional.
 */
export type <%= E %>Create = globalThis.Partial<globalThis.Omit<<%= _child.baseClass %>, '<%= _child.discriminatorProp %>'>> &
  globalThis.Partial<globalThis.Omit<<%= E %>, '<%= _child.discriminatorProp %>'>>;
export type <%= E %>Update = <%= E %>Create;

/** The base table's column keys: what a flat input is split by (`splitByOwner`). */
const <%= _C('BASE') %> = <%= _child.baseTable %>;
export const <%= _C('BASE_KEYS') %>: globalThis.ReadonlySet<string> = new globalThis.Set(globalThis.Object.keys(getTableColumns(<%= _C('BASE') %>)));

<%_ } _%>
<%_ if (_base) { _%>
/** The kinds of a <%= entityName %>: the discriminator's choices. */
export type <%= E %>Kind = <%= E %>['<%= _base.discriminatorProp %>'];

/**
 * A <%= entityName %> read across its kinds (RFC-0006 §3.3): each child nested under its own key, a
 * base-only kind bare. Narrow it with a `switch` on `<%= _base.discriminatorProp %>`.
 */
export type <%= E %>OfKind =
<%- _base.kinds.map((k) => { const c = _base.children.find((x) => x.as === k); return `  | (${E} & { ${_base.discriminatorProp}: '${k}'${c ? `; ${c.relKey}: ${c.className}` : ''} })`; }).join('\n') %>;

/** One kind, flat: the base's columns and the child's, at one level. What `listKind` returns. */
export interface <%= E %>FlatByKind {
<%_ _base.children.forEach((c) => { _%>
  <%= c.as %>: Flattened<<%= E %> & { <%= c.relKey %>: <%= c.className %> }, '<%= c.relKey %>'>;
<%_ }) _%>
}

/** A row filter over this table — what the cross-kind reads hand `list`. */
type <%= E %>RowFilter = RowFilter<typeof <%= entityNamePlural %>>;

/** The relation key each child kind is read under, and the one `asKind` narrows by. */
const <%= _C('CHILD_KEY_BY_KIND') %> = {
<%_ _base.children.forEach((c) => { _%>
  <%= c.as %>: '<%= c.relKey %>',
<%_ }) _%>
} as const;

/** The children a read of these kinds joins — only the kinds asked for, all of them when none are. */
function <%= _H('KindJoins') %>(kinds: readonly <%= E %>Kind[] | undefined): {
<%_ _base.children.forEach((c) => { _%>
  <%= c.relKey %>?: true;
<%_ }) _%>
} {
  return {
<%_ _base.children.forEach((c) => { _%>
    ...(kinds === undefined || kinds.includes('<%= c.as %>') ? { <%= c.relKey %>: true as const } : {}),
<%_ }) _%>
  };
}

/**
 * The orphan predicate: a row whose kind has a child table but no child row (RFC-0006 §2.2). A module-level
 * function with camelCase bindings only, because it reads the children's table exports (emitted-name hygiene, #813).
 */
function <%= _H('OrphanFilter') %>(dbClient: DrizzleClient<Relations>, rootRow: typeof <%= entityNamePlural %>) {
  return or(
<%_ _base.children.forEach((c) => { _%>
    and(
      eq(rootRow.<%= _base.discriminatorProp %>, '<%= c.as %>'),
      notExists(dbClient.select({ one: sql`1` }).from(<%= c.plural %>).where(eq(<%= c.plural %>.id, rootRow.id))),
    ),
<%_ }) _%>
  );
}

<%_ } _%>
<%_ if (_createGuard) { _%>
/** The kinds that have a child table, and the create path that writes both rows for each (`KindRequiresChildError`). */
const <%= _C('CHILD_CREATE_PATH') %> = {
<%_ familyBase.children.forEach((c) => { _%>
  <%= c.as %>: '<%= c.createPath %>',
<%_ }) _%>
} as const;

<%_ if (_upsert) { _%>
/** What upserts both rows of each: the child's own, on this table's natural key. */
const <%= _C('CHILD_UPSERT_PATH') %> = {
<%_ familyBase.children.forEach((c) => { _%>
  <%= c.as %>: '<%= c.upsertPath %>',
<%_ }) _%>
} as const;

<%_ } _%>
<%_ } _%>
<%_ if (_derived) { _%>
/**
 * The columns this table derives from a parent row, each with the parents it is read from (RFC-0006 §2.4): filled
 * by a scalar subquery on the parent's primary key, in the same statement as the write.
 */
const <%= _C('DERIVED') %>: readonly DerivedColumn[] = [
<%_ matchFills.forEach((f) => { _%>
  {
    key: '<%= f.key %>',
<%_ if (f.anyValue !== undefined) { _%>
    // A CHECK holds this column: what it allows where the parent isn't there, so the foreign key refuses the row.
    anyValue: '<%= f.anyValue %>',
<%_ } _%>
    sources: [
<%_ f.sources.forEach((src) => { _%>
      { fkKey: '<%= src.fkKey %>', fkColumn: <%= entityNamePlural %>.<%= src.fkKey %>, parentTable: <%= src.parentTable %>, parentId: <%= src.parentTable %>.id, parentValue: <%= src.parentTable %>.<%= src.parentProp %><% if (src.tenant) { %>, tenant: { key: '<%= src.tenant.prop %>', column: <%= entityNamePlural %>.<%= src.tenant.prop %>, parentColumn: <%= src.parentTable %>.<%= src.tenant.parentProp %> }<% } %> },
<%_ }) _%>
    ],
  },
<%_ }) _%>
];

<%_ } _%>
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
<%_ /* ADR-041: the spine alone, the spine wrapped in one capability mixin, or
      the generated `<Entity>ComposedBase` when two or more stack. Built in
      entity-locals.js so both shapes live in one place. REL-2 (#587) threads
      `Relations` as the spine's THIRD type argument there, so a composed base
      carries the manifest exactly as a bare spine does. */ _%>
export class <%= classNames.repository %> extends <%- repositoryExtendsClause %> {
  readonly table = <%= entityNamePlural %>;
<% if (hasTimestamps || hasSoftDelete || hasUserTracking || scopeTenantScoped || followedScopes || references || versionTree || insertOnly || numbered) { -%>

<% if (_child) { -%>
  // Behaviors of a joined-table child (RFC-0006 §2.3). The child declares none of the lifecycle behaviors
  // (R5): <% if (isTheTenant) { %>its id is the base's, which is the tenant itself<% } else { %>its tenant column is a copy of the base's, pinned by a composite FK<% } %><% if (followedScopes?.baseScope) { %>, and its row is in scope only
  // while its base row is (`baseScope`)<% } %>.
<% } else { -%>
  // Behaviors declared in YAML -> generated as config object
<% } -%>
  protected override readonly behaviors: BehaviorConfig = {
    timestamps: <%= !!hasTimestamps %>,
    softDelete: <%= !!hasSoftDelete %>,
    userTracking: <%= !!hasUserTracking %>,
    tenantScoped: <%= !!scopeTenantScoped %>,
<% if (isTheTenant) { -%>
    // TEN-2: a row here is a tenant itself, so its own id says whose it is.
<% } -%>
<% if (scopeTenantScoped) { -%>
    tenantColumn: '<%= scopeTenantColumn %>',
<% } -%>
<% if (tenantColumnNullable) { -%>
    tenantNullable: true, // some rows belong to no tenant
<% } -%>
<% if (followedScopes?.baseScope) { -%>
    baseScope: <%= followedScopes.scopeConst %>.baseScope,
<% } -%>
<% if (followedScopes?.ownerScope) { -%>
    // PART-2: in scope only while the owner's row is (the owner's own scope<% if (!followedScopes.ownerIsTheTenant) { %>, its tenant axis pinned by the key<% } %>).
    ownerScope: <%= followedScopes.scopeConst %>.ownerScope,
<% } -%>
<% if (followedScopes?.children) { -%>
    // FAM-2: a row is in scope only while its child's owner is (the child's own `ownerScope`).
    children: <%= followedScopes.scopeConst %>.children,
<% } -%>
<% if (followedScopes?.seenThrough) { -%>
    // PEOPLE-1: a person is read by whoever shares a tenant with them, which their memberships say.
    seenThrough: <%= followedScopes.scopeConst %>.seenThrough,
<% } -%>
<% if (references) { -%>
    // REF-2: a write naming a row the caller can't read is refused like one naming no row.
    references: <%= references %>,
<% } -%>
<% if (versionTree) { -%>
    // VERSION-1: every write of this repository reads the version first, and is refused when that is frozen.
    version: <%= versionTree.treeConst %>,
<% } -%>
<% if (numbered) { -%>
    // A create that leaves `<%= numbered.key %>` out gets the next one among the rows with the same `<%= numbered.within %>`.
    numbered: { key: '<%= numbered.key %>', within: '<%= numbered.within %>', owner: <%= numbered.owner %> },
<% } -%>
<% if (insertOnly) { -%>
    // insert_only: rows are only ever added, so an update or a delete is refused by name.
    insertOnly: '<%= entityName %>',
<% } -%>
  };
<% } -%>
<% if (_upsert || eavValueTable || hasIntegrationSurface || _uniqueKeys.length > 0) { -%>

  // What the errors of an upsert call this entity.
  protected override readonly entityName = '<%= entityName %>';
<% } -%>
<% if (_discProp) { -%>

  // The kind of a row never changes (RFC-0006 §4.1), so an upsert neither sets it nor updates a row of another one.
  protected override readonly discriminator = '<%= _discProp %>';
<% } -%>
<% if (_uniqueKeys.length > 0) { -%>

  // What `upsertMany` may conflict on (UPSERT-1): this table's uniques, by their columns<% if (scopeTenantScoped && !isTheTenant) { %>, the tenant's left out<% } %>.
  protected override readonly uniqueKeys = [
<%_ _uniqueKeys.forEach((u) => { _%>
    <%- _key(u) %>,
<%_ }) _%>
  ] as const;
<% } -%>
<% if (_createGuard && (_batchUpsert || hasIntegrationSurface)) { -%>

  // The kinds with a table of their own: an upsert of one here would write no child, so it is refused, naming what writes both rows.
  protected override readonly childKinds = <%= _C(_upsert ? 'CHILD_UPSERT_PATH' : 'CHILD_CREATE_PATH') %>;
<% } -%>
<% if (walksCascades) { -%>

  // FAM-1: other rows go when a row here does. Where one of them is a family child, `delete` takes its base row too.
  protected override readonly cascades = { from: '<%= entityNamePlural %>', steps: CASCADES, tables: SCOPES };
<% } -%>
<% if (hasPatternConfig) { -%>

  // Per-entity `<%= patternName %>` pattern config (from YAML `config:` block).
  // The pattern's base class declares `protected readonly patternConfig: TConfig`
  // typed via its `configSchema`; this concrete record is read by the base at
  // runtime (identical shape to `behaviors: BehaviorConfig`).
  protected override readonly patternConfig = <%- renderPatternConfigLiteral(patternConfig, '  ', '  ') %> as const;
<% } -%>
<%_ capabilityMixins.filter((cap) => cap.hasConfig).forEach((cap) => { _%>

  // Per-entity `<%= cap.name %>` capability config (from the entity YAML).
  // The capability's mixin declares `<%= cap.configProperty %>`; this concrete
  // record fills it — ADR-041 §6's config hand-off for a layered capability.
  // Public: a runtime-shipped mixin declares it public (declaration emit,
  // ADR-041.1), and a public override also fills a protected declaration.
  override readonly <%= cap.configProperty %> = <%- renderPatternConfigLiteral(cap.config, '  ', '  ') %> as const;
<%_ }) _%>
<%_ if (hasIntegrationSurface) { _%>

  // Inbound-integration write surface (#374). Drives the generic integrationUpsertOne /
  // findByExternalIdProjected / softDeleteByExternalId on the base. A resolver
  // finds a parent by its external id in the caller's tenant ('self' → this.table).
  protected readonly integrationConfig: IntegrationUpsertConfig = {
    conflictTarget: [<%- integrationConfig.conflictTarget.map((c) => `'${c}'`).join(', ') %>],
<%_ if (integrationConfig.noTenantIndex) { _%>
    // The tenant column can be empty, so the rows with no tenant have a unique index of their own.
    noTenantIndex: true,
<%_ } _%>
    writeColumns: [<%- integrationConfig.writeColumns.map((c) => `'${c}'`).join(', ') %>],
    fkResolvers: [
<%_ integrationFkResolvers.forEach((fk) => { _%>
      { column: '<%= fk.column %>', writeKey: '<%= fk.writeKey %>', lookup: '<%= fk.lookup %>'<%- fk.ref !== null ? `, ref: SCOPES.${fk.ref}` : '' %><%- fk.via !== null ? `, via: ${fk.via}` : '' %><%= fk.strict ? ', strict: true' : '' %> },
<%_ }); _%>
    ],
    localFks: [
<%_ integrationLocalFks.forEach((fk) => { _%>
      { column: '<%= fk.column %>'<%= fk.strict ? ', strict: true' : '' %> },
<%_ }); _%>
    ],
    projectionColumns: [<%- integrationConfig.projectionColumns.map((c) => `'${c}'`).join(', ') %>],
    eav: <%= integrationConfig.eav %>,
    softDelete: <%= integrationConfig.softDelete %>,
  };
<%_ } _%>

<%_ if (_cf) { _%>
  /** The one that reads and writes the custom fields' two tables. */
  private readonly fieldStore = new CustomFieldStore(<%= _cf.tablesConst %>);

<%_ } _%>
<%_ if (eavEnabled) { -%>
  constructor(
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>db: DrizzleClient<Relations>,
    private readonly fieldValues: FieldValueService,
  ) {
    super(db);
    this.requireRelationalQuery('<%= entityNamePlural %>');
    this.claimGeneratedReads(<%= classNames.repository %>);
<%_ if (hasFeed) { _%>
    // This entity is a live feed, which reads the manifest's scope alone: an override of `scopeAndOn` throws.
    this.claimFeedScope();
<%_ } _%>
  }

  /**
   * EAV dual-write override (#374 seam → #124 live path). Delegates to the
   * shared FieldValueService so the inbound-integration write joins the same tx.
   */
  protected override async writeCustomFields(
    db: DrizzleTx,
    entityId: string,
    userId: string,
    fields: globalThis.Record<string, unknown>,
  ): Promise<void> {
    await this.fieldValues.upsertFieldsTransactional('<%= entityName %>', entityId, userId, fields, db);
  }
<%_ } else { -%>
<%_ if (_child) { _%>
  constructor(
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>db: DrizzleClient<Relations>,
    // The pair write goes through the base's OWN repository, so its tenant stamp and timestamps apply (RFC-0006 §4.1).
    private readonly baseRepo: <%= _child.baseRepositoryClass %>,
  ) {
<%_ } else { _%>
  constructor(<%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>db: DrizzleClient<Relations>) {
<%_ } _%>
    super(db);
    // Every read runs on db.query.<%= entityNamePlural %> — fail HERE, naming the cause,
    // if the injected client was built without the relations manifest.
    this.requireRelationalQuery('<%= entityNamePlural %>');
    // findById / findByIds / list are defined below, so a pattern base class or
    // capability mixin overriding one of them would never run — throw, naming it.
    this.claimGeneratedReads(<%= classNames.repository %>);
<%_ if (hasFeed) { _%>
    // This entity is a live feed, which reads the manifest's scope alone: an override of `scopeAndOn` throws.
    this.claimFeedScope();
<%_ } _%>
  }
<%_ } -%>

  // ═══════════════════════════════════════════════════════════════════════
  // The read surface (READ-1, docs/specs/READ-1.md; REL-2 #587)
  //
  // Every read takes the same shape knobs — a root `columns` mask<% if (_typedInclude) { %> and a
  // typed `with` include<% } %> — inferred at the call site. The signatures live HERE,
  // not on the base: with `TRelations` and the table key as naked type
  // parameters, `DBQueryConfig<…>['with']` is a TS2536 (REL-2 §2.1).
  //
  // ONE execution path for the read surface below — `findById`, `findByIds`,
  // `list` and every plain `queries:` / `belongs_to` finder run on RQBv2
  // (`db.query.<%= entityNamePlural %>`), with or without options. (`count`, and a
  // `via:` / `select:` finder, keep the core builder's `scopeAnd`.) The root
  // predicate is ONE call — `this.rootFilter(where)`, the caller's row filter AND
  // this repository's scope, both rendered against the table RQBv2 hands the
  // callback. RQBv2 ALIASES the root (`"<%= entityNamePlural %>" as "d0"`), so
  // anything rendered against the real table name would not be in scope there
  // (REL-2 §10 Found #9, #840). Every HOP is scoped by the relations manifest.
  //
  // Depth is uncapped here: charter I4 asks for ONE statement, not a shallow
  // one. The depth cap is an HTTP concern (`api.includes.max_depth`).
  // ═══════════════════════════════════════════════════════════════════════

<%_ /* ADR-046: one loop over the derived, emitted repository methods; `m.kind`
      chooses the body. Names and parameter names are printed, never built. */ _%>
<%_ _methods.forEach((m, i) => { _%>
<%_ if (m.kind === 'find_by_id') { _%>
  override async <%= m.name %><%- _readGenerics %>(
    <%= m.params[0].name %>: string,
    opts?: <%- _readOpts %>,
  ): Promise<<%- _readResult %> | null> {
    const row = await this.db.query.<%= entityNamePlural %>.findFirst({
      where: { RAW: this.rootFilter((t) => eq(t.id, <%= m.params[0].name %>)) },
      columns: this.checkColumns<C>(opts?.columns),<%- _withLine %>
    });
    return (row as <%- _readResult %> | undefined) ?? null;
  }
<%_ } else if (m.kind === 'find_by_ids') { _%>

  /**
   * One statement for many ids (READ-1 §2.4): `[]` issues none (after the scope's
   * boundary check), duplicates are
   * read once, rows come back in INPUT order, and a missing / soft-deleted /
   * out-of-scope id is simply absent. A mask that omits `id` still orders — `id`
   * is selected and stripped again. Not chunked: Postgres caps a statement at
   * 65 535 parameters.
   */
  override async <%= m.name %><%- _readGenerics %>(
    <%= m.params[0].name %>: readonly string[],
    opts?: <%- _readOpts %>,
  ): Promise<Array<<%- _readResult %>>> {
    const unique = this.uniqueIds(<%= m.params[0].name %>);
    if (unique.length === 0) {
      // No statement — but the same boundary check one would make (strict throws).
      this.assertReadScope();
      return [];
    }
    const mask = this.byIdsColumns(this.checkColumns<C>(opts?.columns));
    const rows = await this.db.query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter((t) => inArray(t.id, unique)) },
      columns: mask.columns,<%- _withLine %>
    });
    return this.inInputOrder(rows, unique, mask.stripId) as Array<<%- _readResult %>>;
  }
<%_ } else if (m.kind === 'list') { _%>

  /**
   * `where` is a ROW FILTER — `(t) => eq(t.name, x)` — never a pre-rendered SQL:
   * it is handed the aliased root. `sort` is column keys, rendered the same way.
   */
  override async <%= m.name %><%- _readGenerics %>(
    <%= m.params[0].name %>?: ListOptions<typeof <%= entityNamePlural %>> & <%- _readOpts %>,
    tx?: DrizzleTx,
  ): Promise<Array<<%- _readResult %>>> {
    const sort = <%= m.params[0].name %>?.sort;
<%_ if (_pagedByIds) { _%>
    const page = this.pageByIds(<%= m.params[0].name %>, tx);
<%_ } _%>
    // A caller's transaction was opened by this client, so it carries the same relations.
    const rows = await (this.runner(tx) as typeof this.db).query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter(<% if (_pagedByIds) { %>page.where<% } else { %><%= m.params[0].name %>?.where<% } %>) },
      columns: this.checkColumns<C>(<%= m.params[0].name %>?.columns),<%- _alsoReads(m.params[0].name) %>
      orderBy: sort === undefined || sort.length === 0 ? undefined : (t) => this.orderByOn(t, sort) ?? [],
      limit: <%= m.params[0].name %>?.limit,
      offset: <% if (_pagedByIds) { %>page.offset<% } else { %><%= m.params[0].name %>?.offset<% } %>,
    });
    return rows as Array<<%- _readResult %>>;
  }
<%_ } else if (m.kind === 'count') { _%>

  /**
   * `where` is a ROW FILTER over THIS table. Overridden only to type it: inside a
   * capability mixin the base's `count` is typed over `PgTable`, which would let
   * another table's filter through — and, where column names coincide, count on
   * the wrong predicate (READ-1 review R-1).
   */
  override async <%= m.name %>(<%= m.params[0].name %>?: RowFilter<typeof <%= entityNamePlural %>>): Promise<number> {
    return super.<%= m.name %>(<%= m.params[0].name %>);
  }
<%_ } else if (m.kind === 'list_flat' || m.kind === 'count_flat') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ if (m.kind === 'list_flat') { _%>

  /**
   * This kind's rows, flat, filtered and sorted on the BASE's columns (RFC-0006 §3.3): the base's `<%= m.delegatesTo.method %>`, which
   * is what a child's HTTP list reads — its default sort is `created_at desc, id desc`, and `created_at` is the base's.
   * `opts.with` names this table's own relations; they are joined in the same statement.
   */
  async <%= m.name %><W extends <%= E %>Include = <%= E %>NoInclude>(
    <%= _p[0] %>?: ListOptions<typeof <%= _child.baseTable %>>,
    <%= _p[1] %>?: { with?: W },
  ): Promise<Array<<%= E %>Flat<W>>> {
    return this.baseRepo.<%= m.delegatesTo.method %>('<%= _child.as %>', <%= _p[0] %>, <%= _p[1] %>?.with) as unknown as Array<<%= E %>Flat<W>>;
  }
<%_ } else { _%>

  /** How many rows `<%= _methods.find((x) => x.kind === 'list_flat').name %>` ranges over, on the same scope: the base's `<%= m.delegatesTo.method %>`. */
  async <%= m.name %>(<%= _p[0] %>?: RowFilter<typeof <%= _child.baseTable %>>): Promise<number> {
    return this.baseRepo.<%= m.delegatesTo.method %>('<%= _child.as %>', <%= _p[0] %>);
  }
<%_ } _%>
<%_ } else if (m.kind === 'with_base' || _isAcross(m) || m.kind === 'orphans') { _%>
<%_ /* RFC-0006 (#875) §3 — the family reads. Each is a derived method (`src/derived/api/entity.ts`, caused by the
      child's `inherits:` or the base's `discriminator:`); the first of each kind opens its banner. */ _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ const _firstOfKind = i === 0 || (_isAcross(m) ? !_isAcross(_methods[i - 1]) : _methods[i - 1].kind !== m.kind); _%>
<%_ if (m.kind === 'with_base') { _%>
<%_ if (_firstOfKind) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The base row (RFC-0006 §3.2, #875) — a <%= entityName %> IS a kind of a <%= _child.relKey %>
  //
  // `findWithBase` is `findById` with the base joined in and its columns hoisted
  // to the root: it CALLS `findById` / `findByIds`, so ONE statement (a primary-key
  // lateral join) and the one scope body — `columns` / `with` still apply to this table.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ if (m.returns === 'one') { _%>

  async <%= m.name %><W extends <%= E %>Include & { <%= _child.relKey %>?: never } = <%= E %>NoInclude, C extends <%= E %>Columns | undefined = undefined>(
    <%= _p[0] %>: string,
    <%= _p[1] %>?: ReadOptions<W, C>,
  ): Promise<<%= E %>Flat<W, C> | null> {
    const row = await this.findById(<%= _p[0] %>, { ...<%= _p[1] %>, with: { ...<%= _p[1] %>?.with, <%= _child.relKey %>: true as const } } as never);
    return row ? (flattenBase(row as never, '<%= _child.relKey %>') as <%= E %>Flat<W, C>) : null;
  }
<%_ } else { _%>

  /** One statement for many ids, flat — it IS `findByIds` (no statement for `[]`, input order, absent when out of scope), with the base joined in. */
  async <%= m.name %><W extends <%= E %>Include & { <%= _child.relKey %>?: never } = <%= E %>NoInclude, C extends <%= E %>Columns | undefined = undefined>(
    <%= _p[0] %>: readonly string[],
    <%= _p[1] %>?: ReadOptions<W, C>,
  ): Promise<Array<<%= E %>Flat<W, C>>> {
    const rows = await this.findByIds(<%= _p[0] %>, { ...<%= _p[1] %>, with: { ...<%= _p[1] %>?.with, <%= _child.relKey %>: true as const } } as never);
    return rows.map((row) => flattenBase(row as never, '<%= _child.relKey %>')) as Array<<%= E %>Flat<W, C>>;
  }
<%_ } _%>
<%_ } else if (_isAcross(m)) { _%>
<%_ if (_firstOfKind) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // Reading across kinds (RFC-0006 §3.3, §6, #875)
  //
  // The base scan plus ONE primary-key lateral join per child kind asked for —
  // a single statement (charter I4), on the same root scope as every read here.
  // Each child is scoped by the relations manifest like any other hop.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>
<%_ if (m.kind === 'all_kinds') { _%>

  /**
   * Every row with its child nested under its kind's key, a base-only kind bare. `kinds` filters the scan
   * and joins only those children. A row whose kind has a child table but no child row throws
   * `OrphanBaseError` (see `findOrphans`).
   */
  async <%= m.name %>(
    <%= _p[0] %>?: ListOptions<typeof <%= entityNamePlural %>> & { kinds?: readonly <%= E %>Kind[] },
  ): Promise<<%= E %>OfKind[]> {
    const kinds = <%= _p[0] %>?.kinds;
    const where: <%= E %>RowFilter = (t) =>
      and(<%= _p[0] %>?.where?.(t), kinds === undefined ? undefined : inArray(t.<%= _base.discriminatorProp %>, [...kinds]));
    const rows = await this.<%= _listName %>({
      where,
      sort: <%= _p[0] %>?.sort,
      limit: <%= _p[0] %>?.limit,
      offset: <%= _p[0] %>?.offset,
      with: <%= _H('KindJoins') %>(kinds),
    } as never);
    return rows.map((row) => asKind<<%= E %>OfKind>(row, '<%= _base.discriminator %>', <%= _C('CHILD_KEY_BY_KIND') %>));
  }
<%_ } else if (m.kind === 'kind_by_id') { _%>

  /** One row by id with its child, narrowed by kind. `null` when absent or out of scope. */
  async <%= m.name %>(<%= _p[0] %>: string): Promise<<%= E %>OfKind | null> {
    const row = await this.<%= _findByIdName %>(<%= _p[0] %>, { with: <%= _H('KindJoins') %>(undefined) } as never);
    return row ? asKind<<%= E %>OfKind>(row, '<%= _base.discriminator %>', <%= _C('CHILD_KEY_BY_KIND') %>) : null;
  }
<%_ } else if (m.kind === 'list_kind') { _%>

  /**
   * One kind, flat (the base's columns and the child's at one level), filtered and sorted on BASE columns —
   * the read a child's HTTP list uses, since `created_at` and `occurred_at` live here.
   *
   * `childWith` is an include tree for the CHILD's own includes (`{ transcripts: true }`): it is joined under the
   * child's relation key in the same statement (charter I4), so a child list with an include is still one statement.
   */
  async <%= m.name %><K extends keyof <%= E %>FlatByKind>(
    <%= _p[0] %>: K,
    <%= _p[1] %>?: ListOptions<typeof <%= entityNamePlural %>>,
    <%= _p[2] %>?: globalThis.Record<string, unknown>,
  ): Promise<Array<<%= E %>FlatByKind[K]>> {
    const where: <%= E %>RowFilter = (t) =>
      and(eq(t.<%= _base.discriminatorProp %>, <%= _p[0] %>), <%= _p[1] %>?.where?.(t));
    const rows = await this.<%= _listName %>({
      where,
      sort: <%= _p[1] %>?.sort,
      limit: <%= _p[1] %>?.limit,
      offset: <%= _p[1] %>?.offset,
      with:
        <%= _p[2] %> === undefined
          ? <%= _H('KindJoins') %>([<%= _p[0] %>])
          : ({ [<%= _C('CHILD_KEY_BY_KIND') %>[<%= _p[0] %>]]: { with: <%= _p[2] %> } } as never),
    } as never);
    return rows.map((row) =>
      flattenBase(
        asKind<<%= E %>OfKind>(row, '<%= _base.discriminator %>', <%= _C('CHILD_KEY_BY_KIND') %>) as never,
        <%= _C('CHILD_KEY_BY_KIND') %>[<%= _p[0] %>],
      ),
    ) as unknown as Array<<%= E %>FlatByKind[K]>;
  }
<%_ } else { _%>

  /** How many rows of one kind, on the same scope as `count`. */
  async <%= m.name %>(<%= _p[0] %>: <%= E %>Kind, <%= _p[1] %>?: RowFilter<typeof <%= entityNamePlural %>>): Promise<number> {
    return this.count((t) => and(eq(t.<%= _base.discriminatorProp %>, <%= _p[0] %>), <%= _p[1] %>?.(t)));
  }
<%_ } _%>
<%_ } else { _%>

  /**
   * Rows whose kind has a child table but no child row — the integrity the database cannot enforce (the base
   * is inserted first, RFC-0006 §2.2). For jobs and tests; the generated write path never produces one. One
   * statement, on the base's root scope: a child row is looked for whatever ITS scope says, because an absent
   * child is the question.
   */
  async <%= m.name %>(<%= _p[0] %>?: { limit?: number }): Promise<<%= E %>[]> {
    const rows = await this.db.query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter((t) => <%= _H('OrphanFilter') %>(this.db, t)) },
      // A `limit` without an order is an arbitrary subset; `id` makes it one.
      orderBy: { id: 'asc' },
      limit: <%= _p[0] %>?.limit,
    });
    return rows as <%= E %>[];
  }
<%_ } _%>
<%_ } else if (m.kind === 'kind_of') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /**
   * Which kind the live row is, over the rows an update or a delete of `<%= _p[0] %>` matches; `null` when there is none. A grant
   * on a <%= entityName %> doesn't cover its kinds, so its service asks for the kind's own permission before it changes one
   * (ACCESS-2c-2). No lock: a row's kind never changes.
   */
  async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>?: DrizzleTx): Promise<<%= E %>Kind | null> {
    this.assertTenantWritable('<%= m.name %>');
    const rows = await this.runner(<%= _p[1] %>)
      .select({ kind: <%= entityNamePlural %>.<%= familyBase.discriminatorProp %> })
      .from(<%= entityNamePlural %>)
      .where(this.liveRow(<%= _p[0] %>));
    return rows[0]?.kind ?? null;
  }
<%_ } else if (m.kind === 'pair_create') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The pair write (RFC-0006 §4.1, #875)
  //
  // A <%= entityName %> is two rows sharing one id: the base's and this table's. `create`, `update` and `delete`
  // OVERRIDE the inherited ones, on purpose — the inherited `create` would insert a row here with no
  // base row. The base half goes through the base's own repository (its tenant stamp, timestamps and
  // soft-delete apply), both halves in ONE transaction: the caller's when a `tx` is passed, else one opened here.
  // ═══════════════════════════════════════════════════════════════════════

  /** The kind this child writes is fixed ('<%= _child.as %>'); an input that names another is refused. */
  private assertOwnKind(baseSlice: globalThis.Record<string, unknown>): void {
    const named = baseSlice['<%= _child.discriminatorProp %>'];
    if (named !== undefined && named !== '<%= _child.as %>') {
      throw new KindMismatchError('<%= entityName %>', '<%= _child.as %>', `the input names kind '${globalThis.String(named)}'`);
    }
  }

  /** Both rows or neither, in one transaction (a savepoint of the caller's): whatever stops the child's insert takes the base row back. */
  override async <%= m.name %>(<%= _p[0] %>: <%= E %>Create, <%= _p[1] %>?: DrizzleTx): Promise<<%= E %>Flat> {
    const { base, own } = splitByOwner(<%= _p[0] %>, <%= _C('BASE_KEYS') %>);
    this.assertOwnKind(base);
<%- _ownerCheck('own', _p[1]) -%>
    return inSavepointAgain(this.db, <%= _p[1] %>, async (txClient) => {
      const baseRow = await this.baseRepo.create({ ...base, <%= _child.discriminatorProp %>: '<%= _child.as %>' }, txClient, PAIR_WRITE);
      const [childRow] = await this.runner(txClient)
        .insert(this.table)
        .values(this.childValues({ ...own, id: baseRow.id<% if (childTenantProp) { %>, <%= childTenantProp %>: baseRow.<%= childTenantProp %><% } %> }))
        .returning();
      return this.flat(childRow, baseRow);
    });
  }

  /** A write's values for this table, with its derived `match:` columns filled (typed as the table's insert). */
  private childValues(values: globalThis.Record<string, unknown>): typeof this.table.$inferInsert {
    return this.deriveColumns(values, 'create') as typeof this.table.$inferInsert;
  }

  /** The flat row of a written pair: the one owner of flattening is `flattenBase`. */
  private flat(childRow: <%= E %> | undefined, baseRow: <%= _child.baseClass %>): <%= E %>Flat {
    return flattenBase({ ...childRow, <%= _child.relKey %>: baseRow } as <%= E %> & { <%= _child.relKey %>: <%= _child.baseClass %> }, '<%= _child.relKey %>') as <%= E %>Flat;
  }

<%_ } else if (m.kind === 'pair_update') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
  /**
   * Update across both tables. A `<%= _child.discriminatorProp %>` key throws `KindImmutableError`. The pair is found
   * and locked first (scoped), so a row of another kind is never touched through this repository; then the base is
   * updated — its guards (tenant, a derived column) run BEFORE anything of this table's is written, so a guard error
   * a caller swallows in its own transaction leaves nothing half written; then this table's row, by its id alone: the
   * base's half may have taken the row out of the caller's scope (a patch that sets `deletedAt`), and both halves are
   * written or neither, on a savepoint of the caller's transaction.
   * The base update runs whenever it has something to write<%= _child.baseTimestamps ? ' — always, because it bumps updated_at' : '' %>.
   * `null` when no live <%= entityName %> in the caller's scope has the id.
   */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: <%= E %>Update, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %>Flat | null> {
    if ((<%= _p[1] %> as globalThis.Record<string, unknown>)['<%= _child.discriminatorProp %>'] !== undefined) {
      throw new KindImmutableError('<%= entityName %>');
    }
    this.assertTenantWritable('update');
    const { base, own } = splitByOwner(<%= _p[1] %>, <%= _C('BASE_KEYS') %>);
    return inSavepointAgain(this.db, <%= _p[2] %>, async (txClient) => {
      const before = await this.<%= _methods.find((x) => x.kind === 'find_for_write').name %>(<%= _p[0] %>, <%= _p[1] %>, txClient);
      if (before === null) return null;
<%_ if (_checksOwn) { _%>
      // After the read, so a row that isn't there is not found whatever the update names.
<%_ if (references) { _%>
      const kept = await this.assertFollowedReadable(own, txClient, { current: eq(this.col('id'), <%= _p[0] %>) });
<%_ } else { _%>
      await this.assertFollowedReadable(own, txClient);
<%_ } _%>
<%_ } _%>
      // Both halves behind one question, asked while the pair is in the caller's scope: the base's half may take it out (a
      // patch that sets `deletedAt`), and `null` from here means that neither was written.
      return this.changing({ kind: 'update', <%= _p[0] %>, input: own }, txClient, async (handle) => {
<% if (_child.baseTimestamps) { -%>
        const baseRow = await this.baseRepo.update(<%= _p[0] %>, base, handle);
        // Its owner was deleted between the two statements. Nothing is written yet.
        if (baseRow === null) return null;
<% } else { -%>
        const baseRow =
          globalThis.Object.keys(base).length > 0
            ? await this.baseRepo.update(<%= _p[0] %>, base, handle)
            : (await this.runner(handle).select().from(<%= _C('BASE') %>).where(eq(<%= _C('BASE') %>.id, <%= _p[0] %>)))[0];
        // Its owner was deleted between the two statements. Nothing is written yet.
        if (baseRow === null || baseRow === undefined) return null;
<% } -%>
        if (globalThis.Object.keys(own).length === 0) return this.flat(before, baseRow);
        const [childRow] = await this.runner(handle)
          .update(this.table)
          .set(this.deriveColumns(<%- references ? '{ ...own, ...kept }' : 'own' %>, 'update'))
          .where(eq(this.col('id'), <%= _p[0] %>))
          .returning();
        return this.flat(childRow, baseRow);
      });
    });
  }

<%_ } else if (m.kind === 'pair_delete') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
  /**
   * Delete the pair by deleting the base row (RFC-0006 §4.1): hard — the FK cascade removes this row; soft — the
   * base's `deleted_at` is set and this row leaves scope through the `EXISTS`. Returns the flat row it deleted, read
   * first because the cascade takes this table's half with it; `null` for an id that is not a live <%= entityName %> in
   * the caller's scope, so a row of another kind is never deleted through this repository.
   */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>?: DrizzleTx): Promise<<%= E %>Flat | null> {
    this.assertTenantWritable('delete');
    return inTransactionAgain(this.db, <%= _p[1] %>, async (txClient) => {
      const row = await this.lockedFlat({ kind: 'delete', <%= _p[0] %> }, <%- _child.baseSoftDelete ? "'no key update'" : "'update'" %>, txClient);
      if (row === null) return null;
      const baseRow = await this.baseRepo.<%= m.name %>(<%= _p[0] %>, txClient);
      return baseRow === null ? null : this.flat(row, baseRow);
    });
  }

<%_ } else if (m.kind === 'pair_restore') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
  /** Bring back a <%= entityName %> whose base row was soft-deleted (`<%= _child.baseRepositoryClass %>.<%= m.name %>`), and return it flat; `null` when there is none. */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>?: DrizzleTx): Promise<<%= E %>Flat | null> {
    this.assertTenantWritable('<%= m.name %>');
    return inTransactionAgain(this.db, <%= _p[1] %>, async (txClient) => {
      const [own] = await this.runner(txClient)
        .select()
        .from(this.table)
        .where(this.scopeAnd(eq(this.col('id'), <%= _p[0] %>)));
      if (own === undefined) return null;
      const baseRow = await this.baseRepo.<%= m.name %>(<%= _p[0] %>, txClient);
      return baseRow === null ? null : this.flat(own, baseRow);
    });
  }

<%_ } else if (m.kind === 'find_for_write') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
  /** The live flat row an update is about to change, both its rows locked until `<%= _p[2] %>` ends (LAYER-3). */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: <%= E %>Update, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %>Flat | null> {
    this.assertTenantWritable('<%= m.name %>');
<%_ if (versionTree) { _%>
    // An owner the caller can't read is said before the version is, whose refusal names it (VERSION-1).
    if (!(await this.ownersReadable(<%= _p[0] %>, <%= _p[1] %>, <%= _p[2] %>))) return null;
<%_ } _%>
    return this.lockedFlat({ kind: 'update', <%= _p[0] %>, input: <%= _p[1] %> }, this.lockFor(<%= _p[1] %>, this.table, <%= _C('BASE') %>), <%= _p[2] %>);
  }

  /** The pair `change` is about, locked in the order every write takes its locks: the version they are under, the base row, this one. */
  private lockedFlat(
    change: ChangeById,
    strength: 'update' | 'no key update',
    tx?: DrizzleTx,
  ): Promise<<%= E %>Flat | null> {
    return this.changing(change, tx, async (handle) => {
      const [found] = await this.runner(handle)
        .select({ base: getTableColumns(<%= _C('BASE') %>), own: getTableColumns(this.table) })
        .from(<%= _C('BASE') %>)
        .innerJoin(this.table, eq(this.table.id, <%= _C('BASE') %>.id))
        .where(this.scopeWithBase(eq(<%= _C('BASE') %>.id, change.id)))
        .for(strength);
      return found === undefined ? null : this.flat(found.own, found.base);
    });
  }

<%_ } else if (m.kind === 'fields_create') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  // ═══════════════════════════════════════════════════════════════════════
  // Custom fields (`custom_fields:`, FIELDS-2)
  //
  // The row and its values, in one transaction. The fields are looked up in the
  // row's own tenant and all checked before anything is written.
  // ═══════════════════════════════════════════════════════════════════════
  override async <%= m.name %>(<%= _p[0] %>: <%= E %>Write, <%= _p[1] %>?: DrizzleTx): Promise<<%= E %>WithFields> {
    return this.fieldStore.create<globalThis.Partial<<%= E %>>, <%= E %>>(this.db, <%= _p[1] %>, <%= _p[0] %>, {
      tenantOf: (row) => this.tenantOf(this.stampTenant(row) as <%= E %>),
      insert: (row, on) => super.<%= m.name %>(row, on),
    });
  }
<%_ } else if (m.kind === 'fields_update') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: <%= E %>Write, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %>WithFields | null> {
    return this.fieldStore.update<globalThis.Partial<<%= E %>>, <%= E %>>(this.db, <%= _p[2] %>, <%= _p[1] %>, {
      tenantOf: (row) => this.tenantOf(row),
      lock: (row, on) => super.<%= _methods.find((x) => x.kind === 'fields_find_for_write').name %>(<%= _p[0] %>, row, on),
      update: (row, on) => super.<%= m.name %>(<%= _p[0] %>, row, on),
    });
  }
<%_ } else if (m.kind === 'fields_find_for_write') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /** With its `fields` when the update sends some, to compare them, and when it asks for nothing, to answer with. */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: <%= E %>Write, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %> | <%= E %>WithFields | null> {
    return this.fieldStore.findForWrite<globalThis.Partial<<%= E %>>, <%= E %>>(this.db, <%= _p[2] %>, <%= _p[1] %>, {
      tenantOf: (row) => this.tenantOf(row),
      lock: (row, on) => super.<%= m.name %>(<%= _p[0] %>, row, on),
    });
  }
<%_ } else if (m.kind === 'definition_update') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /** A field with values, or with options, keeps its type (`defines_custom_fields:`, FIELDS-2). */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: globalThis.Partial<<%= E %>>, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %> | null> {
    return explainTypeChange(<%= _p[1] %>, () => super.<%= m.name %>(<%= _p[0] %>, <%= _p[1] %>, <%= _p[2] %>));
  }
<%_ } else if (m.kind === 'fields_describe') { _%>

  /** The fields the caller's tenant has now. Refused inside `withAllTenants()`: one key is another field in each tenant. */
  async <%= m.name %>(): Promise<RuntimeCustomFieldDescription[]> {
    return this.fieldStore.describe(this.db, this.tenantOf(this.stampTenant({}) as <%= E %>));
  }
<%_ } else if (m.kind === 'fields_search') { _%>
<%_ const [_asked] = m.params.map((x) => x.name); _%>

  /** What `list` and `count` take to match and to sort by the caller's custom fields. Refused inside `withAllTenants()`, as the list of them is. */
  async <%= m.name %>(<%= _asked %>: RuntimeCustomFieldSearch): Promise<RuntimeCustomFieldsFound> {
    return this.fieldStore.search(this.db, () => this.tenantOf(this.stampTenant({}) as <%= E %>), <%= _asked %>);
  }
<%_ } else if (m.kind === 'kind_guard') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  // ═══════════════════════════════════════════════════════════════════════
  // Writes through the base (RFC-0006 §4.1, #875)
  // ═══════════════════════════════════════════════════════════════════════

  /** Refuses a `<%= familyBase.discriminatorProp %>` key: a row does not change kind. The database refuses it for any row with a child. */
  override async <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %>: globalThis.Partial<<%= E %>>, <%= _p[2] %>?: DrizzleTx): Promise<<%= E %> | null> {
    if (<%= _p[1] %>.<%= familyBase.discriminatorProp %> !== undefined) throw new KindImmutableError('<%= entityName %>');
    return super.update(<%= _p[0] %>, <%= _p[1] %>, <%= _p[2] %>);
  }
<%_ } else if (m.kind === 'create_guard') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /** A kind with a child table is created through the child (`KindRequiresChildError`); a base-only kind is created here. */
  override async <%= m.name %>(<%= _p[0] %>: globalThis.Partial<<%= E %>>, <%= _p[1] %>?: DrizzleTx, <%= _p[2] %>?: PairWrite): Promise<<%= E %>> {
    assertBaseOnlyKind('<%= entityName %>', this.insertedKind(<%= _p[0] %>), <%= _C('CHILD_CREATE_PATH') %>, <%= _p[2] %>);
    return super.create(<%= _p[0] %>, <%= _p[1] %>);
  }
<%_ } else if (m.kind === 'upsert_through_base') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
  /**
   * Upsert the pair on the base's natural key (RFC-0006 §4.2): the base row on its declared key, then this row on
   * `id`, both or neither, in one transaction (a savepoint of the caller's). `SET` carries the columns the input carries (a key left out is left alone, an
   * explicit `null` clears) and never the key, the kind, the tenant or `created_at`. A natural key that exists
   * under another kind throws `KindMismatchError`, and writes nothing.
   *
   * `created` is THIS table's: whether the <%= entityName %> row was inserted. `baseCreated` is the base's. They differ
   * when a base row exists with no child row (an orphan): the upsert repairs it, and that is a created <%= entityName %>
   * under an updated <%= _child.baseName %>.
   *
   * A row whose values are the ones there is left alone, and `changed` is true when either row was written. The pair's
   * times are the base's, so a change to this table alone writes the base row too.
<%_ if (scopeHasUserAxis) { _%>
   *
   * The conflict carries what `update` carries, so a caller never takes a <%= entityName %> it can't write: that throws
   * `OutOfScopeWriteError`, and the base's write goes back with it.
<%_ } _%>
   */
  async <%= m.name %>(
    <%= _p[0] %>: <%= E %>Create,
    <%= _p[1] %>?: DrizzleTx,
  ): Promise<{ row: <%= E %>Flat; created: boolean; changed: boolean; baseCreated: boolean }> {
    const { base, own } = splitByOwner(<%= _p[0] %>, <%= _C('BASE_KEYS') %>);
    this.assertOwnKind(base);
<%_ if (!references) { _%>
<%- _ownerCheck('own', _p[1], _LIFECYCLE_OFF) -%>
<%_ } _%>
    // A key that is no column is refused here, before any statement.
    const set = this.conflictSet(own, ['id']);
    return inSavepointAgain(this.db, <%= _p[1] %>, async (txClient) => {
      const baseInput = { ...base, <%= _child.discriminatorProp %>: '<%= _child.as %>' as const };
      const upsertedBase = await this.baseRepo.upsertByNaturalKey(baseInput, txClient, PAIR_WRITE);
      let baseRow = upsertedBase.row;
<%_ if (references) { _%>
      // After the base row, whose id says which row of this table the upsert writes; a refusal takes both back.
      await this.assertFollowedReadable(own, txClient, { lifecycle: false, current: this.scopeAnd(eq(this.col('id'), baseRow.id)) });
<%_ } _%>
      const [written] = await this.runner(txClient)
        .insert(this.table)
        .values(this.childValues({ ...own, id: baseRow.id<% if (childTenantProp) { %>, <%= childTenantProp %>: baseRow.<%= childTenantProp %><% } %> }))
        .onConflictDoUpdate({
          target: this.col('id'),
          set,
<%_ if (scopeHasUserAxis) { _%>
          setWhere: and(this.scopeAnd(), this.differs(this.comparedColumns(own, ['id']))),
<%_ } else { _%>
          setWhere: this.differs(this.comparedColumns(own, ['id'])),
<%_ } _%>
        })
        .returning({ ...getTableColumns(this.table), upsertCreated: sql<boolean>`(xmax = 0)` });
      let childRow: <%= E %>;
      let created = false;
      if (written === undefined) {
        // Left alone: it was already so, or it is one the caller can't write.
        const [there] = await this.runner(txClient)
          .select()
          .from(this.table)
          .where(this.scopeAnd(eq(this.col('id'), baseRow.id)));
        if (there === undefined) throw new OutOfScopeWriteError('<%= entityName %>');
        childRow = there as <%= E %>;
      } else {
        const { upsertCreated, ...row } = written;
        childRow = row as <%= E %>;
        created = upsertCreated;
        if (!upsertedBase.changed) baseRow = (await this.baseRepo.upsertByNaturalKey(baseInput, txClient, PAIR_TOUCH)).row;
      }
      const changed = upsertedBase.changed || written !== undefined;
      return { row: this.flat(childRow, baseRow), created, changed, baseCreated: upsertedBase.created };
    });
  }
<%_ } else if (m.kind === 'upsert_own') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>

  /**
   * One statement, `INSERT … ON CONFLICT (<%= naturalKey.conflictTarget.join(', ') %>) DO UPDATE` (RFC-0006 §4.2): the natural key
   * is the declared `natural_key` index, tenant-prefixed, so one tenant's upsert never touches another's row.
<%_ if (insertOnly) { _%>
   * Rows are only ever added (`insert_only`): a row that is there is returned as it is, whatever the input says of it.
   * `created` is true when the row was inserted, and only then is `changed`. One out of the caller's scope is
   * `OutOfScopeWriteError`, with nothing of it.
<%_ } else { _%>
   * `SET` carries the columns the input carries plus `updated_at` — never the key, the kind, the tenant, the natural
   * key's columns or `created_at`; a key left out is left alone, an explicit `null` clears. A row whose values are the
   * ones there is left alone, `updated_at` too. A soft-deleted match is updated and stays deleted. `created` is true
   * when the row was inserted, `changed` when anything was written.
   *
   * It updates only a row `update()` would (charter I3). One out of the caller's scope is `OutOfScopeWriteError`, and
   * nothing is written.
<%_ } _%>
<%_ if (_discProp) { _%>
   * So is a row with this key under ANOTHER kind: `KindMismatchError`, whoever owns the transaction.
<%_ } _%>
   */
  async <%= m.name %>(
    <%= _p[0] %>: globalThis.Partial<<%= E %>><% if (_cf) { %> & { fields?: never }<% } %>,
    <%= _p[1] %>?: DrizzleTx,
<%_ if (_createGuard) { _%>
    <%= _p[2] %>?: PairWrite,
<%_ } _%>
  ): Promise<{ row: <%= E %>; created: boolean; changed: boolean }> {
<%_ if (_createGuard) { _%>
    assertBaseOnlyKind('<%= entityName %>', this.insertedKind(<%= _p[0] %>), <%= _C('CHILD_UPSERT_PATH') %>, <%= _p[2] %>);
<%_ } _%>
<%_ if (_cf) { _%>
    refuseCustomFields(<%= _p[0] %>, '<%= m.name %>');
<%_ } _%>
<%_ if (_createGuard) { _%>
    return this.upsertRow(<%= _p[0] %>, <%- _key(naturalKey) %>, <%= _p[1] %>, { rewrite: <%= _p[2] %> === PAIR_TOUCH });
<%_ } else { _%>
    return this.upsertRow(<%= _p[0] %>, <%- _key(naturalKey) %>, <%= _p[1] %>);
<%_ } _%>
  }
<%_ } else if (m.kind === 'version_operation') { _%>
<%_ const _p = m.params.map((x) => x.name); _%>
<%_ const _op = versionOperation(m.name); _%>
<%_ if (m === _versionOps[0]) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // The operations on a version (version_of, VERSION-1)
  //
  // Each joins the transaction it is given or opens one, locks the owner and then the version, and refuses, by name,
  // a version that is not in the state it starts from. What each does is `VersionOperations`, in the runtime.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>

  /** <%- _op.about %> */
  <%= m.name %>(<%= _p[0] %>: string, <%= _p[1] %><%= _op.txRequired ? '' : '?' %>: DrizzleTx): Promise<<%- m.returns === 'swap' ? `VersionSwap<${E}>` : E %>> {
    return this.versionOperations('<%= m.name %>').<%= m.name %>(<%= _p.join(', ') %>);
  }
<%_ } else if (m.kind === 'finder' || m.kind === 'finder_projection') { _%>
<%_
// The `by:` columns are the parameters that bind a field; their TS types come
// from `queryTypes`, in the same order.
const _t = queryTypes[m.name];
const _cols = m.params.filter((p) => p.field !== undefined);
const _sig = _cols.map((p, i) => `${p.name}: ${_t.params[i].tsType}`).join(', ');
const _multi = _cols.length > 1;
const _pred = _cols.map((p) => `eq(t.${p.name}, ${p.name})`);
const _predExpr = _multi ? `and(${_pred.join(', ')})` : _pred[0];
_%>
<%_ /* A plain by-column finder takes the read options (READ-1 §2.3). A `select:`
      projection returns picked fields and a `via:` finder joins a junction with
      its own query, so neither carries them — REL-2 §5.4: the read surface
      exposes SHAPES, not queries. */ _%>
<%_ if (m.kind === 'finder_projection') { _%>

  async <%= m.name %>(<%- _sig %>): Promise<<%- _t.returnType %>> {
<% if (m.unique) { -%>
    const rows = await this.baseQuery(<%- _multi ? 'and(' : '' %><%- _cols.map(p => `eq(this.table['${p.name}'], ${p.name})`).join(', ') %><%- _multi ? ')' : '' %>)
      .limit(2);
    return atMostOne(rows as <%= classNames.entity %>[], '<%= classNames.repository %>', '<%= m.name %>');
<% } else { -%>
    const rows = await this.baseQuery(<%- _multi ? 'and(' : '' %><%- _cols.map(p => `eq(this.table['${p.name}'], ${p.name})`).join(', ') %><%- _multi ? ')' : '' %>)<%- m.order ? `.orderBy(${m.order.direction}(this.table['${columnProperty(m.order.column)}']))` : '' %>;
    return rows as <%= classNames.entity %>[];
<% } -%>
  }
<%_ } else { _%>

  async <%= m.name %><%- _readGenerics %>(
    <%- _sig %>,
    opts?: <%- _readOpts %>,
  ): Promise<<%- m.unique ? `${_readResult} | null` : `Array<${_readResult}>` %>> {
<% if (m.unique) { -%>
    const rows = await this.db.query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter((t) => <%- _predExpr %>) },
      columns: this.checkColumns<C>(opts?.columns),<%- _withLine %>
      limit: 2,
    });
    return atMostOne(rows as Array<<%- _readResult %>>, '<%= classNames.repository %>', '<%= m.name %>');
<% } else { -%>
    const rows = await this.db.query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter((t) => <%- _predExpr %>) },
      columns: this.checkColumns<C>(opts?.columns),<%- _withLine %>
<%- m.order ? `      orderBy: { ${columnProperty(m.order.column)}: '${m.order.direction}' },\n` : '' %>    });
    return rows as Array<<%- _readResult %>>;
<% } -%>
  }
<%_ } _%>
<%_ } else if (m.kind === 'fk_finder') { _%>
<%_
// The FK column's property is the `belongs_to` entry's own, found by the
// foreign key the derivation names.
const _fkColumn = belongsTo.find((rel) => rel.field === m.params[0].field).camelField;
const _orderBy = m.order ? columnProperty(m.order.column) : null;
_%>
<%_ if (m === _firstFkFinder) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // FK traversal methods (one per relationship that holds a key)
  // The rows that hold a given parent's id.
  // A FK method whose name collides with a unique/via/select declarative query
  // is skipped — that declarative query is the more specific intent and wins.
  // ═══════════════════════════════════════════════════════════════════════
<%_ } _%>

  async <%= m.name %><%- _readGenerics %>(
    <%= m.params[0].name %>: string,
    opts?: { limit?: number } & <%- _readOpts %>,
  ): Promise<Array<<%- _readResult %>>> {
    const rows = await this.db.query.<%= entityNamePlural %>.findMany({
      where: { RAW: this.rootFilter((t) => eq(t.<%= _fkColumn %>, <%= m.params[0].name %>)) },
      columns: this.checkColumns<C>(opts?.columns),<%- _withLine %>
<%_ if (m.order) { _%>
      // The order `queries:` declares; `id` settles ties, so a `limit` takes the same rows each time.
      orderBy: { <%= _orderBy %>: '<%= m.order.direction %>'<%- _orderBy === 'id' ? '' : ", id: 'asc'" %> },
<%_ } else { _%>
      // A `limit` without an order is an arbitrary subset; `id` makes it one.
      orderBy: opts?.limit === undefined ? undefined : { id: 'asc' },
<%_ } _%>
      limit: opts?.limit,
    });
    return rows as Array<<%- _readResult %>>;
  }
<%_ } else if (m.kind === 'eav_upsert') { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // EAV compound writes (task #23) — generated from eav_value_table: true
  // ═══════════════════════════════════════════════════════════════════════
  /**
   * Upsert "current" value rows on this table's own unique, one row per owner
   * and field (`eav_value_table`). Used by the service's
   * upsertFieldsTransactional to dual-write a bag of dynamic fields
   * atomically with the owning entity.
   */
  async <%= m.name %>(
    <%= m.params[0].name %>: Array<globalThis.Partial<<%= classNames.entity %>>>,
    <%= m.params[1].name %>?: DrizzleTx,
  ): Promise<<%= classNames.entity %>[]> {
    const written = await this.upsertRows(<%= m.params[0].name %>, <%- _key(eavValueKey) %>, <%= m.params[1].name %>);
    return written.map(({ row }) => row);
  }
<%_ } _%>
<%_ /* The section banner prints once the core and family reads end — whenever the YAML declares a by-column
      finder, even one that lost its name to an FK finder below. */ _%>
<%_ if (i === _lastRead) { _%>
<%_ if (_derived) { _%>

  // ═══════════════════════════════════════════════════════════════════════
  // Derived `match:` columns (RFC-0006 §2.4)
  //
  // <%- matchFills.map((f) => `\`${f.key}\``).join(', ') %> <%= matchFills.length > 1 ? 'are' : 'is' %> a copy of a column of a parent row, never client input: every insert and update
  // fills it with a scalar subquery on the parent, in the same statement. A parent that is not there, or is another
  // tenant's, is refused by the foreign key (SQLSTATE 23503), and the two get one answer.
  // ═══════════════════════════════════════════════════════════════════════

  protected override deriveColumns(
    data: globalThis.Record<string, unknown>,
    mode: 'create' | 'update',
  ): globalThis.Record<string, unknown> {
    return fillDerivedColumns('<%= entityName %>', data, mode, <%= _C('DERIVED') %>);
  }
<%_ } _%>
<%_ } _%>
<%_ if ((_isRead(m) || _isWrite(m)) && !(i + 1 < _methods.length && (_isRead(_methods[i + 1]) || _isWrite(_methods[i + 1])))) { _%>
<% if (hasDeclarativeQueries) { -%>

  // ═══════════════════════════════════════════════════════════════════════
  // Declarative queries (from queries: block in entity YAML)
  // ═══════════════════════════════════════════════════════════════════════
<% } -%>
<%_ } _%>
<%_ }) _%>

  // Inherited from <%= repositoryBaseClass %>:
<%_ repositoryInheritedMethods.forEach(line => { _%>
  //   <%= line %>
<%_ }) _%>
}
