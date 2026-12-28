/**
 * The API surface vocabulary — one table per kind the derivation carries, read
 * by the API tab (and, in A5, the edge panel).
 *
 * `src/derived/api/types.ts` names every method kind, origin kind and result
 * shape the generator emits. What Studio *calls* each one, which section it
 * sits in and in what order it is listed is decided here, once. Nothing outside
 * this file branches on a kind literal: the view model (`surface-view.ts`)
 * looks a kind up here and the tab renders the descriptor it gets back.
 *
 * REL-3's navigator is one more service kind; READ-1 §2.5's variants are more
 * repository kinds; #679 retires the `unmodelled` rows. Each is an edit to
 * these tables — not a conditional in a component.
 *
 * No colour lives here. A relation-sourced origin borrows its edge kind's
 * colour from `graph/edge-kinds.ts`, so the chip and the line it explains are
 * the same colour by construction.
 */
import type { EntityApiSurface, Origin, ProjectApiSurface } from '@studio-shared';

import { formatIssuePath } from './yaml-issues';

// ── The derivation's own unions, read off its types (never restated) ───────

type RepositoryMethod = EntityApiSurface['repository']['methods'][number];
type ServiceMethod = EntityApiSurface['service']['methods'][number];
type UseCase = EntityApiSurface['useCases'][number];

export type RepositoryKind = RepositoryMethod['kind'];
export type ServiceKind = ServiceMethod['kind'];
export type UseCaseKind = UseCase['kind'];
export type Shape = RepositoryMethod['returns'];
export type ReadOptionsShape = RepositoryMethod['readOptions'];
export type UnmodelledKind = ProjectApiSurface['unmodelled'][number]['kind'];

// ── Sections ────────────────────────────────────────────────────────────────

export type SectionId = 'repository' | 'service' | 'useCases' | 'http' | 'includes';

export interface SectionDescriptor {
  id: SectionId;
  label: string;
  order: number;
  /** What the section says when the entity contributes nothing to it. */
  empty: string;
}

export const SURFACE_SECTIONS: Record<SectionId, SectionDescriptor> = {
  repository: { id: 'repository', label: 'Repository', order: 0, empty: 'No repository methods.' },
  service: { id: 'service', label: 'Service', order: 1, empty: 'No service methods.' },
  useCases: { id: 'useCases', label: 'Use cases', order: 2, empty: 'No use cases.' },
  http: { id: 'http', label: 'HTTP', order: 3, empty: 'No routes.' },
  includes: {
    id: 'includes',
    label: 'Includes',
    order: 4,
    // Charter I6: HTTP is closed by default, so an empty allowlist is a
    // statement about the API, not a missing answer.
    empty: 'No `api.includes` declared — `?include=` is closed.',
  },
};

// ── Method kinds ────────────────────────────────────────────────────────────

export interface KindDescriptor {
  /** The short tag shown on the row. */
  label: string;
  section: SectionId;
  /** Position within the section; rows of one kind keep the derivation's order. */
  order: number;
}

export const REPOSITORY_KINDS: Record<RepositoryKind, KindDescriptor> = {
  find_by_id: { label: 'by id', section: 'repository', order: 0 },
  find_by_ids: { label: 'by ids', section: 'repository', order: 1 },
  list: { label: 'list', section: 'repository', order: 2 },
  count: { label: 'count', section: 'repository', order: 3 },
  fk_finder: { label: 'FK finder', section: 'repository', order: 4 },
  finder: { label: 'finder', section: 'repository', order: 5 },
  finder_projection: { label: 'projection finder', section: 'repository', order: 6 },
  eav_upsert: { label: 'EAV upsert', section: 'repository', order: 7 },
  with_base: { label: 'with base', section: 'repository', order: 8 },
  list_flat: { label: 'list flat', section: 'repository', order: 9 },
  count_flat: { label: 'count flat', section: 'repository', order: 10 },
  all_kinds: { label: 'all kinds', section: 'repository', order: 11 },
  kind_by_id: { label: 'kind by id', section: 'repository', order: 12 },
  list_kind: { label: 'list kind', section: 'repository', order: 13 },
  count_kind: { label: 'count kind', section: 'repository', order: 14 },
  kind_of: { label: 'kind of a row', section: 'repository', order: 27 },
  orphans: { label: 'orphans', section: 'repository', order: 15 },
  pair_create: { label: 'pair create', section: 'repository', order: 16 },
  pair_update: { label: 'pair update', section: 'repository', order: 17 },
  pair_delete: { label: 'pair delete', section: 'repository', order: 18 },
  upsert_own: { label: 'upsert', section: 'repository', order: 19 },
  upsert_through_base: { label: 'upsert through base', section: 'repository', order: 20 },
  pair_restore: { label: 'pair restore', section: 'repository', order: 21 },
  find_for_write: { label: 'locked read', section: 'repository', order: 22 },
  kind_guard: { label: 'kind guard', section: 'repository', order: 23 },
  create_guard: { label: 'create guard', section: 'repository', order: 24 },
  version_operation: { label: 'version', section: 'repository', order: 25 },
  inherited: { label: 'inherited', section: 'repository', order: 26 },
  fields_create: { label: 'create with custom fields', section: 'repository', order: 28 },
  fields_update: { label: 'update with custom fields', section: 'repository', order: 29 },
  fields_find_for_write: { label: 'locked read with custom fields', section: 'repository', order: 30 },
  fields_describe: { label: 'custom fields there are', section: 'repository', order: 31 },
  definition_update: { label: 'update a custom field', section: 'repository', order: 32 },
  fields_search: { label: 'match and sort by custom fields', section: 'repository', order: 33 },
};

export const SERVICE_KINDS: Record<ServiceKind, KindDescriptor> = {
  read: { label: 'read', section: 'service', order: 0 },
  get: { label: 'API get', section: 'service', order: 1 },
  page: { label: 'API page', section: 'service', order: 2 },
  search: { label: 'API search', section: 'service', order: 3 },
  finder: { label: 'finder', section: 'service', order: 4 },
  junction_list: { label: 'junction list', section: 'service', order: 5 },
  junction_attach: { label: 'junction attach', section: 'service', order: 6 },
  junction_detach: { label: 'junction detach', section: 'service', order: 7 },
  junction_set_primary: { label: 'junction primary', section: 'service', order: 8 },
  capability_forwarder: { label: 'capability', section: 'service', order: 9 },
  eav_read: { label: 'EAV read', section: 'service', order: 10 },
  eav_write: { label: 'EAV write', section: 'service', order: 11 },
  with_base: { label: 'with base', section: 'service', order: 12 },
  list_flat: { label: 'list flat', section: 'service', order: 13 },
  count_flat: { label: 'count flat', section: 'service', order: 14 },
  all_kinds: { label: 'all kinds', section: 'service', order: 15 },
  kind_by_id: { label: 'kind by id', section: 'service', order: 16 },
  list_kind: { label: 'list kind', section: 'service', order: 17 },
  count_kind: { label: 'count kind', section: 'service', order: 18 },
  orphans: { label: 'orphans', section: 'service', order: 19 },
  create: { label: 'create', section: 'service', order: 20 },
  update: { label: 'update', section: 'service', order: 21 },
  delete: { label: 'delete', section: 'service', order: 22 },
  create_with_owner: { label: 'create with its owner', section: 'service', order: 20 },
  create_with_owner_ask: { label: 'create with its owner, ask', section: 'service', order: 27 },
  upsert_own: { label: 'upsert', section: 'service', order: 23 },
  upsert_add: { label: 'upsert, adds only', section: 'service', order: 24 },
  upsert_through_base: { label: 'upsert through base', section: 'service', order: 25 },
  version_operation: { label: 'version', section: 'service', order: 26 },
  eav_ask: { label: 'EAV ask', section: 'service', order: 27 },
  custom_fields: { label: 'custom fields there are', section: 'service', order: 28 },
  inherited: { label: 'inherited', section: 'service', order: 28 },
};

export const USE_CASE_KINDS: Record<UseCaseKind, KindDescriptor> = {
  find_by_id: { label: 'find by id', section: 'useCases', order: 0 },
  list: { label: 'list', section: 'useCases', order: 1 },
  create: { label: 'create', section: 'useCases', order: 2 },
  update: { label: 'update', section: 'useCases', order: 3 },
  delete: { label: 'delete', section: 'useCases', order: 4 },
  find_by_id_with_fields: { label: 'find by id + fields', section: 'useCases', order: 5 },
  list_with_fields: { label: 'list + fields', section: 'useCases', order: 6 },
  custom_fields: { label: 'custom fields there are', section: 'useCases', order: 9 },
  query: { label: 'query', section: 'useCases', order: 7 },
  search: { label: 'search', section: 'useCases', order: 8 },
};

// ── Result shapes and read options ──────────────────────────────────────────

/** What follows the `→` in a row's signature. */
export const SHAPE_LABELS: Record<Shape, string> = {
  one: 'one',
  many: 'many',
  count: 'count',
  projection: 'projection',
  none: 'void',
  // A version that went live, and the one it replaced.
  swap: 'one + the one it replaced',
  forwarded: 'forwarded',
};

/** The read-options flag on a repository read; `null` shows no flag. */
export const READ_OPTIONS_LABELS: Record<ReadOptionsShape, string | null> = {
  none: null,
  columns: 'columns',
  with: 'with',
  'columns+with': 'columns + with',
};

// ── Origins ─────────────────────────────────────────────────────────────────

/**
 * An origin as the tab classifies it. A `yaml` origin in a junction's YAML is
 * its own kind: what the reader needs to see is *which junction*, not a path
 * inside a file they did not select.
 */
export type OriginKind = 'base' | 'pattern' | 'capability' | 'yaml' | 'junction';

export interface OriginKindDescriptor {
  kind: OriginKind;
  /** Words before the origin's subject — `pattern Integrated`. */
  label: string;
  /** Position among the inherited groups. */
  order: number;
  /** Whether the chip opens the YAML that declared it. */
  linksToYaml: boolean;
}

export const ORIGIN_KINDS: Record<OriginKind, OriginKindDescriptor> = {
  yaml: { kind: 'yaml', label: '←', order: 0, linksToYaml: true },
  junction: { kind: 'junction', label: 'junction', order: 1, linksToYaml: true },
  capability: { kind: 'capability', label: 'capability', order: 2, linksToYaml: false },
  pattern: { kind: 'pattern', label: 'pattern', order: 3, linksToYaml: false },
  base: { kind: 'base', label: 'base', order: 4, linksToYaml: false },
};

export function originKind(origin: Origin): OriginKind {
  if (origin.from === 'yaml') return origin.at.doc.kind === 'junction' ? 'junction' : 'yaml';
  return origin.from;
}

/** What follows the label on an origin chip. Empty for `base`. */
export function originSubject(origin: Origin): string {
  switch (origin.from) {
    case 'base':
      return '';
    case 'pattern':
      return origin.pattern;
    case 'capability':
      return origin.capability;
    case 'yaml': {
      if (origin.at.doc.kind === 'junction') return origin.at.doc.name;
      const where = formatIssuePath(origin.at.path);
      return origin.at.note != null ? `${where} (${origin.at.note})` : where;
    }
  }
}

/** The YAML section a `relationships.<name>` origin lives under. */
export const RELATIONSHIPS_KEY = 'relationships';

/** The YAML section a role-derived relation (`<entity>.roles.<role>`) lives under. */
export const ROLES_KEY = 'roles';

// ── Nodes the derivation does not describe yet ──────────────────────────────

export interface UnmodelledDescriptor {
  /** What the node is, in the tab's heading. */
  label: string;
  /** The one-line answer the tab gives instead of a method list. */
  headline: string;
}

export const UNMODELLED_KINDS: Record<UnmodelledKind, UnmodelledDescriptor> = {
  junction: { label: 'junction', headline: 'not modelled yet (#679)' },
};

// ── The edge panel (STUDIO-2 §5) ────────────────────────────────────────────

/**
 * The edge panel's groups, in the order they are listed: what the relation
 * generates on the entity that declares it, then on the other entity, then
 * what its inverse generates, then the include keys both expose.
 */
export type EdgeGroupId = 'declaring' | 'other' | 'inverse' | 'includes';

export interface EdgeGroupDescriptor {
  id: EdgeGroupId;
  /** Words before the group's subject — `on contact`; the inverse's id rides in its chip. */
  label: string;
  order: number;
  /** What the group says when it has no rows. */
  empty: string;
}

export const EDGE_GROUPS: Record<EdgeGroupId, EdgeGroupDescriptor> = {
  declaring: {
    id: 'declaring',
    label: 'on',
    order: 0,
    empty: 'No method on the declaring entity: read it through its include key.',
  },
  other: { id: 'other', label: 'on', order: 1, empty: 'Nothing on the other entity from this declaration.' },
  inverse: { id: 'inverse', label: 'inverse', order: 2, empty: 'No inverse declared.' },
  includes: {
    id: 'includes',
    label: 'Include keys',
    order: 3,
    empty: 'No include keys — neither side can be reached with `?include=`.',
  },
};

/** The inverse group's sentence when `inverseOf` names a relation the surface does not list. */
export const EDGE_INVERSE_MISSING = 'is not in the derived surface.';

/** The inverse group's sentence when the inverse is declared and generates no method (a `has_many`). */
export const EDGE_INVERSE_NO_METHODS = 'The inverse generates no method: read it through its include key.';

/**
 * The declaring or inverse group's sentence when the relation generates no method there AND has no include key (a
 * `has_many … through:`, or a relation onto a target with no YAML: REL-1 skips both). The group's own `empty` (and
 * `EDGE_INVERSE_NO_METHODS`) says "read it through its include key", which is true only when there is one.
 */
export const EDGE_NO_METHOD_NO_INCLUDE = 'No method here, and no include key reaches it.';

/** A `generates` entry whose method the entity's own surface does not list — a derivation gap, said plainly. */
export const EDGE_METHOD_MISSING = 'not on the entity surface';

/** What the panel says instead of a method list, per state. Never an empty list. */
export const EDGE_PANEL_STATES = {
  /** An edge whose `relationId` the surface does not list. */
  undescribed: {
    title: 'is not in the derived surface',
    body: 'The surface does not describe this relation. That is a gap in the derivation, not a relation that generates nothing.',
  },
} as const;
