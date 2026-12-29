/**
 * The HTTP include allowlist, at request time (REL-2 §5, charter I6).
 *
 * A client never sends an include TREE. It sends a comma-separated list of dot
 * paths — `?include=contacts,opportunities.account` — and the generated
 * controller looks each one up in a map the emitter compiled from the entity
 * YAML. Two properties follow, and they are the whole point:
 *
 *  1. the tree handed to the repository is always one of finitely many
 *     COMPILE-TIME literals, so there is no client-controlled tree construction
 *     anywhere in the request path;
 *  2. a path that is not a key of that map is a `400`, including on a route that
 *     declares no allowlist at all — closed by default.
 *
 * Deliberately framework-free: it throws {@link IncludeNotAllowedError} and the
 * generated controller maps that to Nest's `BadRequestException`, so the rule is
 * unit-testable without booting an app.
 */

/** A client asked for a path the route's allowlist does not name. */
export class IncludeNotAllowedError extends Error {
  override readonly name = 'IncludeNotAllowedError';
  /** Stable wire code — the generated controller sends it in the 400 body. */
  readonly code = 'include_not_allowed' as const;

  constructor(readonly path: string) {
    super(`include not allowed: '${path}'`);
  }
}

/** Split `?include=` into trimmed, non-empty dot paths, in request order. */
export function parseIncludeParam(raw: string | undefined | null): string[] {
  if (raw === undefined || raw === null) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Merge two allowlisted fragments.
 *
 * Both sides come from the emitter, so the only shapes here are `true` and
 * `{ columns?, with? }`; a relation's `columns` are the same in every fragment
 * that names it. `true` loses to `{ with: … }` (asking for `contacts` and
 * `contacts.account` means the deeper one wins), and two objects merge
 * key-wise. Never mutates its inputs — the fragments are `as const` literals
 * shared by every request.
 */
function mergeFragment(a: unknown, b: unknown): unknown {
  if (a === true) return b;
  if (b === true) return a;
  if (
    typeof a !== 'object' ||
    a === null ||
    typeof b !== 'object' ||
    b === null
  ) {
    return b;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const out: Record<string, unknown> = { ...left };
  for (const [key, value] of Object.entries(right)) {
    out[key] = key in left ? mergeFragment(left[key], value) : value;
  }
  return out;
}

/**
 * Resolve a request's `?include=` against one route's allowlist.
 *
 * Returns `undefined` when nothing was asked for — the caller then takes the
 * plain, include-free read path. Throws {@link IncludeNotAllowedError} naming the
 * first offending path otherwise.
 *
 * `allow` is the emitted `{ '<dot path>': <fragment> }` map for THIS route, or
 * `undefined` when the entity declares no `api.includes` entry for it. The
 * second case is not "allow everything": it is "allow nothing", and the
 * fragment it is typed as is `never`.
 *
 * The returned tree is typed as the union of the allowlisted fragments, not as
 * one literal — merging happens at runtime. Internal callers keep the exact
 * inferred include type (REL-2 §2.3); an HTTP response is serialized JSON whose
 * OpenAPI schema is generated from the same allowlist, so nothing is lost here.
 */
export function resolveAllowedInclude<TFragment = never>(
  raw: string | undefined | null,
  allow: Readonly<Record<string, TFragment>> | undefined,
): TFragment | undefined {
  const paths = parseIncludeParam(raw);
  if (paths.length === 0) return undefined;

  let merged: unknown;
  for (const path of paths) {
    const fragment = allow?.[path];
    if (fragment === undefined) throw new IncludeNotAllowedError(path);
    merged = merged === undefined ? fragment : mergeFragment(merged, fragment);
  }
  return merged as TFragment;
}

/** One relation of a read option widened by an allowlisted fragment (`true` or `{ columns?, with? }`) — see {@link withInclude}. */
function widenRelation(current: unknown, asked: unknown): unknown {
  if (current === undefined || current === true) return asked;
  const { columns: _mask, ...rest } = current as Record<string, unknown>;
  if (asked === true) return Object.keys(rest).length === 0 ? true : rest;
  // The include's own columns, in place of the reference's: the related row as an answer holds it (HTTP-1).
  const { columns, extras, with: askedWith } = asked as { columns?: unknown; extras?: unknown; with?: Record<string, unknown> };
  const currentWith = (rest as { with?: Record<string, unknown> }).with ?? {};
  const merged: Record<string, unknown> = { ...currentWith };
  for (const [key, value] of Object.entries(askedWith ?? {})) merged[key] = widenRelation(currentWith[key], value);
  // `extras` is what the include reads beside the columns: the related row's custom fields (FIELDS-2).
  return { ...rest, ...(columns === undefined ? {} : { columns }), ...(extras === undefined ? {} : { extras }), ...(Object.keys(merged).length === 0 ? {} : { with: merged }) };
}

/**
 * A route's default read (a shape, SHAPES-1) widened by the include the caller asked for, already resolved against the
 * route's allowlist by {@link resolveAllowedInclude}. Returns `shape` itself when nothing was asked for.
 *
 * A relation the shape reads as a reference (a column mask) and the include names comes back as the full row, or as the
 * columns the include asks for where that entity keeps some back: the allowlist is the explicit ask. A relation the shape does not read is added. Never mutates `shape`, an `as const`
 * literal shared by every request. Typed as the shape: the HTTP result type (`<Entity>ApiResult`) is the widened form.
 */
export function withInclude<TShape extends object>(shape: TShape, include: unknown): TShape {
  if (include === undefined) return shape;
  const current = (shape as { with?: Record<string, unknown> }).with ?? {};
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(include as Record<string, unknown>)) {
    merged[key] = widenRelation(current[key], value);
  }
  return { ...shape, with: merged } as TShape;
}
