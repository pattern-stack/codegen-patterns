/**
 * The HTTP include allowlist, at generation time (REL-2 §5, charter I6).
 *
 * Every rule here is a BUILD error, never a runtime one. An allowlist that names
 * a relation the entity does not have, a path deeper than the route's declared
 * cap, or a path that reaches an `api: false` entity fails the command — so the
 * only include trees that can exist at runtime are compile-time literals the
 * emitter checked (and which `satisfies` re-checks against the manifest's own
 * types inside the consumer project).
 *
 * This lives beside the manifest emitter rather than in the hygen half because
 * resolving a dot path needs the WHOLE relation graph, and re-deriving that graph
 * per entity in `prompt-extension.js` would be a second copy of REL-1's
 * `build-graph.ts` (charter I1). The hygen half only ever reads its own entity's
 * YAML to learn WHICH routes have an allowlist.
 *
 * Spelling (#742): a path segment may be the YAML relationship name (`fantasy_teams`)
 * or the manifest's relation key (`fantasyTeams`). Every segment goes through the
 * manifest's own `camelCase` (`./types`) before lookup — one rule, idempotent on
 * keys — and the compiled allowlist, the emitted `api-includes.ts` and the
 * `?include=` wire format all stay in relation keys.
 */

import { apiIncludes, INCLUDE_ROUTES } from '../../schema/entity-definition.schema';
import { hasTypedInclude } from '../../derived/api/entity';
import { closedBy, waysInOf } from '../../derived/api/exposure';
import { customFieldsConstName } from '../../derived/api/names';
import { entityModuleNaming } from '../../config/module-tree';
import { requirementsFor } from '../../derived/access/requirements';
import { answerColumns } from '../../derived/tables/columns';
import { entityTableColumns } from '../../derived/tables/entity';
import { inheritanceChildrenOf, inheritsOf } from '../../schema/inheritance';
import type { RelationGraph } from './build-graph';
import { nearestName } from '../../utils/edit-distance';
import { camelCase, type RelationEdge, type RelationsEmitContext } from './types';
import { partsOf } from '../../schema/parts.js';
export { includePathKey } from './relation-key';

/** An allowlist declaration that cannot be compiled. Fails the command. */
export class IncludeAllowlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncludeAllowlistError';
  }
}

/** One allowlisted dot path, with the include fragment it compiles to. */
export interface CompiledIncludePath {
  /**
   * The dot path in RELATION-KEY form: each declared segment normalised with REL-1's
   * `camelCase` (the YAML relationship name and the key name the same edge). This is
   * the key a client sends in `?include=`. A prefix of a declared path is implied.
   */
  path: string;
  /** Rendered include literal, from the key-form segments: `{ contacts: { with: { account: true } } }`, with `columns` at a hop to an entity that keeps some back. */
  fragment: string;
  /** The entities whose custom fields the fragment reads, each by the constant that does (FIELDS-2). */
  customFields: ReadonlyArray<{ constant: string; from: string }>;
  /** Hop count. Always `<= route.max_depth`. */
  depth: number;
}

/** One route's compiled allowlist. */
export interface CompiledIncludeRoute {
  route: string;
  maxDepth: number;
  paths: CompiledIncludePath[];
}

/** One entity's compiled allowlist, keyed by route. */
export interface CompiledEntityIncludes {
  entity: string;
  /** The entity's table identifier — the manifest's key for it. */
  table: string;
  routes: CompiledIncludeRoute[];
}

/** One hop of an include path: the relation's key, and the columns an answer holds of the row it reaches (`answerColumns`). */
interface IncludeHop {
  key: string;
  columns: readonly string[] | null;
  /** What reads its custom fields, or `null` for an entity with none. */
  customFields: { constant: string; from: string } | null;
}

/**
 * `{ a: { with: { b: true } } }` from the hops `a`, `b`. A hop to an entity that keeps a column back names the ones it
 * shows, `{ a: { columns: { id: true, … } } }`, so an included row holds what that entity's own answer does (HTTP-1).
 */
function renderFragment(hops: readonly IncludeHop[]): string {
  const [head, ...rest] = hops;
  if (head === undefined) throw new IncludeAllowlistError('empty include path');
  const option = [
    ...(head.columns === null ? [] : [`columns: { ${head.columns.map((c) => `${c}: true`).join(', ')} }`]),
    ...(head.customFields === null ? [] : [`extras: ${head.customFields.constant}`]),
    ...(rest.length === 0 ? [] : [`with: ${renderFragment(rest)}`]),
  ];
  return `{ ${head.key}: ${option.length === 0 ? 'true' : `{ ${option.join(', ')} }`} }`;
}

/**
 * Compile every entity's allowlist against the relation graph.
 *
 * Throws {@link IncludeAllowlistError} on the first bad declaration, naming the
 * entity, the route and the offending segment.
 */
export function buildIncludeAllowlists(
  ctx: RelationsEmitContext,
  graph: RelationGraph,
): CompiledEntityIncludes[] {
  // Relation lookup: table -> key -> edge. The graph is the single source for
  // what a dot path may traverse, so an allowlist can never name an edge the
  // manifest does not carry (a `through:` relationship, for instance, which
  // REL-1 skips with a warning — REL-2 does not resurrect it as a route).
  const edgesByTable = new Map<string, Map<string, RelationEdge>>();
  for (const { table, edges } of graph.tables) {
    edgesByTable.set(table, new Map(edges.map((e) => [e.key, e])));
  }

  // table -> entity name, so an `api: false` target can be named in the error.
  const entityByTable = new Map<string, string>(
    ctx.entities.map((e) => [e.plural, e.name]),
  );

  // What an answer holds of each entity's row. A junction has no output schema, so its row is read whole.
  const definitionOf = (name: string) => {
    const def = ctx.definitions.get(name);
    if (!def) throw new IncludeAllowlistError(`'${name}' has no entity YAML in the set.`);
    return def;
  };
  const shownOf = (table: string): readonly string[] | null => {
    const name = entityByTable.get(table);
    const definition = name === undefined ? undefined : ctx.definitions.get(name);
    if (!definition) return null;
    // Whether a time column has a zone names no column, so the project's setting is not asked for.
    return answerColumns(entityTableColumns({ definition, definitionOf, tenancyColumn: ctx.tenancyColumn, behaviorsTimezone: true }));
  };
  const customFieldsOf = (table: string): IncludeHop['customFields'] => {
    const definition = ctx.definitions.get(entityByTable.get(table) ?? '');
    if (definition?.custom_fields === undefined) return null;
    const { entity } = definition;
    return { constant: customFieldsConstName(entity.name), from: entityModuleNaming(entity, ctx.modulesImport ?? '../modules').fieldValuesFile };
  };
  const hopsOf = (table: string, keys: readonly string[]): IncludeHop[] => {
    let at = table;
    return keys.map((key) => {
      at = edgesByTable.get(at)!.get(key)!.targetTable;
      return { key, columns: shownOf(at), customFields: customFieldsOf(at) };
    });
  };

  const out: CompiledEntityIncludes[] = [];

  for (const entity of ctx.entities) {
    const def = ctx.definitions.get(entity.name);
    if (!def) continue;

    const includes = apiIncludes(def);
    if (includes === undefined || Object.keys(includes).length === 0) continue;

    // Gate decision 1 (strict): an entity with no way in cannot expose
    // includes over it. Declaring both is the misunderstanding, not the config.
    if (waysInOf(def).length === 0) {
      throw new IncludeAllowlistError(
        `${entity.name}: 'api.includes' is declared together with ${closedBy(def)} — ` +
          `an entity with no way in has no read to expose an include on. ` +
          `Remove one of them (ADR-043 §6, ADR-044 §7 revision 2026-09-20).`,
      );
    }

    // The two halves of the allowlist have to agree, and they are derived
    // differently: THIS one resolves dot paths against the whole relation graph
    // (junction-derived edges included), while the controller only wires the
    // emitted map when the entity carries a typed include at all — which is
    // gated by `hasTypedInclude` (own non-`through:` relationship, a role edge, a
    // child, or a base with children), because `DBQueryConfig` has no `with` slot
    // for a table whose edges all come from elsewhere (REL-2 §2.5).
    //
    // Left unchecked, an entity whose every edge comes from a junction YAML
    // compiles a perfectly valid allowlist that the controller never reads, and
    // every allowlisted path 400s with nothing to explain it. Fail here instead,
    // where the message can say why. Same asymmetry #679 settles.
    if (!hasTypedInclude(def, inheritanceChildrenOf(entity.name, ctx.definitions.values()), partsOf(entity.name, ctx.definitions.values()))) {
      throw new IncludeAllowlistError(
        `${entity.name}.api.includes: this entity declares no direct relationship of its own and is in no family, ` +
          `so no typed include is emitted for it and the allowlist would never be reached — ` +
          `every path would be a silent 400. Its edges come from a junction (or from a ` +
          `transitive 'through:' relationship, which emits no edge at all). Remove the block ` +
          `until #679 settles junction-derived includes.`,
      );
    }

    const routes: CompiledIncludeRoute[] = [];

    for (const route of INCLUDE_ROUTES) {
      const decl = includes[route];
      if (decl === undefined) continue;

      // Declaring `a.b` implies `a` — a prefix of an allowed path is allowed, so
      // a client can ask for the shallower shape without a second declaration.
      // `wanted` is in RELATION-KEY form: each declared segment goes through
      // REL-1's own `camelCase` before lookup (#742), so `fantasy_teams` and
      // `fantasyTeams` name the same edge and collapse to one entry.
      const wanted = new Set<string>();
      for (const declared of decl.paths) {
        const segments = declared.split('.').map((s) => s.trim());
        if (segments.some((s) => s.length === 0)) {
          throw new IncludeAllowlistError(
            `${entity.name}.api.includes.${route}: '${declared}' is not a dot path over relations.`,
          );
        }
        if (segments.length > decl.max_depth) {
          throw new IncludeAllowlistError(
            `${entity.name}.api.includes.${route}: '${declared}' is ${segments.length} hops deep ` +
              `but max_depth is ${decl.max_depth}. Raise the cap or shorten the path — ` +
              `a path longer than the cap is never silently trimmed.`,
          );
        }
        const keys = segments.map(camelCase);
        let table = entity.plural;
        for (const [index, key] of keys.entries()) {
          const edges = edgesByTable.get(table);
          const edge = edges?.get(key);
          if (!edge) {
            const at = segments.slice(0, index + 1).join('.');
            const segment = segments[index] as string;
            const written = segment !== key ? ` (written '${segment}')` : '';
            const available = [...(edges?.keys() ?? [])];
            const keysClause =
              available.length > 0
                ? `Relation keys at this hop: ${available.join(', ')}.`
                : `Table '${table}' has no relations, so no path continues through it.`;
            const nearest = nearestName(key, available);
            const suggestion = nearest === undefined ? '' : ` Did you mean '${nearest}'?`;
            throw new IncludeAllowlistError(
              `${entity.name}.api.includes.${route}: '${declared}' names no relation at '${at}' — ` +
                `table '${table}' has no relation '${key}'${written} in the generated manifest. ` +
                `${keysClause}${suggestion}`,
            );
          }
          const targetEntity = entityByTable.get(edge.targetTable);
          const targetDef =
            targetEntity === undefined ? undefined : ctx.definitions.get(targetEntity);
          // Gate decision 1 (strict): `api: false` means what ADR-043 §6 says it
          // means, with no per-path override. An entity that SHOULD be reachable
          // through a neighbour can simply not be `api: false`.
          if (targetDef !== undefined && waysInOf(targetDef).length === 0) {
            throw new IncludeAllowlistError(
              `${entity.name}.api.includes.${route}: '${declared}' traverses '${targetEntity}', ` +
                `which declares ${closedBy(targetDef)}. An entity with no way in is not reachable ` +
                `through an exposed neighbour — drop the path, or drop ${closedBy(targetDef)} on ` +
                `'${targetEntity}' (ADR-043 §6, ADR-044 §7 revision 2026-09-20).`,
            );
          }
          // ACCESS-2c-1, 2c-2: who may read a base may not, for that, read a kind that asks for more. The hop would send them the whole of it.
          const from = entityByTable.get(table);
          const fromDef = from === undefined ? undefined : ctx.definitions.get(from);
          if (targetDef !== undefined && fromDef !== undefined && inheritsOf(targetDef)?.base === from && requirementsFor(ctx.definitions.values()).kindsAsked(from!, 'read').some((k) => k.name === targetEntity)) {
            throw new IncludeAllowlistError(
              `${entity.name}.api.includes.${route}: '${declared}' reads the ${targetEntity} itself, and who may read '${from}' may not ` +
                `for that read '${targetEntity}' (its permission is ${requirementsFor(ctx.definitions.values()).of(targetEntity!, 'read').join(' and ')}). Read it through ${targetEntity}'s own routes, or drop the path.`,
            );
          }
          table = edge.targetTable;
        }
        // After the walk, so a path through an `api: false` entity is refused for that first.
        // SHAPES-1: find-by-id's default is `detailed`, which reads every part (and a part's parts) in full. A path that
        // walks only owner → part edges asks for what the default already returns, so it is refused: one way to get it.
        if (route === 'find_by_id') {
          let owner: string | undefined = entity.name;
          let allParts = true;
          for (const segment of declared.split('.').map((s) => camelCase(s.trim()))) {
            const part: string | undefined =
              owner === undefined
                ? undefined
                : partsOf(owner, ctx.definitions.values()).find((p) => p.readWithOwner && camelCase(p.inverse) === segment)?.name;
            if (part === undefined) {
              allParts = false;
              break;
            }
            owner = part;
          }
          if (allParts) {
            throw new IncludeAllowlistError(
              `${entity.name}.api.includes.find_by_id: '${declared}' names parts, which find-by-id's default ` +
                `('detailed', SHAPES-1) already reads in full. Remove the path; an include adds what the shape does ` +
                `not read, or widens a reference to the full row.`,
            );
          }
        }
        for (let i = 1; i <= keys.length; i += 1) {
          wanted.add(keys.slice(0, i).join('.'));
        }
      }

      // Every prefix of a walked path was walked, so no second lookup here.
      const paths: CompiledIncludePath[] = [...wanted].sort().map((path) => {
        const keys = path.split('.');
        const hops = hopsOf(entity.plural, keys);
        return {
          path,
          fragment: renderFragment(hops),
          customFields: hops.flatMap((h) => (h.customFields === null ? [] : [h.customFields])),
          depth: keys.length,
        };
      });

      routes.push({ route, maxDepth: decl.max_depth, paths });
    }

    if (routes.length > 0) {
      out.push({ entity: entity.name, table: entity.plural, routes });
    }
  }

  return out;
}
