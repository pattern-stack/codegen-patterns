/**
 * Pagination envelope + ListQuery contract for generated entity list endpoints
 * (pagination-by-default).
 *
 * Every generated `GET /<entities>` returns a {@link Page} envelope instead of
 * a bare `T[]`. The request shape is {@link ListQuery} (page/cursor/pageSize +
 * default sort) and the keys its route adds ({@link listQuerySchema}): any other is refused.
 *
 * Mirrors the in-repo precedent: the jobs subsystem's `JobRunPage`
 * (`{ items, nextCursor }`) and its opaque keyset cursor codec
 * (`runtime/subsystems/jobs/job-run-keyset-cursor.ts`). The entity envelope
 * EXTENDS that minimal shape with `page/pageCount/total/pageSize` so a numbered
 * UI (jump-to-page) works while `nextCursor` stays contract-stable for the
 * later keyset upgrade.
 *
 * ENGINE NOTE (v1): the generated service's `page` fetches by OFFSET (page-based). The
 * `nextCursor` is computed from the last row and emitted from day one so the
 * contract never changes, but cursor-REQUEST honoring (keyset seek) is a
 * DEFERRED seam — see the KEYSET SEAM in the generated service's `page` / the repository
 * query branch. `ListQuery.cursor` is ACCEPTED (no validation error) even
 * though v1 ignores it for fetching.
 */

import { z } from 'zod';
import { refuseOlderGeneratedCode } from '../base-classes/read-surface';
import { BadRequestError } from '../errors';
import { requestSchema } from './request';

// ============================================================================
// Defaults + clamp
// ============================================================================

/** Default page size when `pageSize` is omitted. */
export const DEFAULT_PAGE_SIZE = 50;
/** What an MCP client gets when it names no page size: fewer, since a model reads every row it is sent (MCP-1). */
export const MCP_DEFAULT_PAGE_SIZE = 20;
/** Hard upper bound on page size to keep a single read bounded. */
export const MAX_PAGE_SIZE = 200;
/** Default page (1-based) when `page` is omitted. */
export const DEFAULT_PAGE = 1;
/** Default sort column. */
export const DEFAULT_SORT_BY = 'created_at';
/** Default sort direction. */
export const DEFAULT_SORT_ORDER = 'desc' as const;

/** Clamp a caller-supplied `pageSize` into `[1, MAX_PAGE_SIZE]`. */
export function clampPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize)) {
    return DEFAULT_PAGE_SIZE;
  }
  const floored = Math.floor(pageSize);
  if (floored < 1) return 1;
  if (floored > MAX_PAGE_SIZE) return MAX_PAGE_SIZE;
  return floored;
}

/** Clamp a caller-supplied `page` to a 1-based integer (floor 1). */
export function clampPage(page: number | undefined): number {
  if (typeof page !== 'number' || !Number.isFinite(page)) {
    return DEFAULT_PAGE;
  }
  const floored = Math.floor(page);
  return floored < 1 ? 1 : floored;
}

// ============================================================================
// ListQuery schema (request)
// ============================================================================

/**
 * What every list takes: paging and the sort. All keys optional. `pageSize` is clamped (default 50, max 200) and
 * `sort_order` defaults to `desc`.
 *
 * `cursor` is accepted but v1 ignores it for fetching (offset engine) — the
 * keyset seek is the deferred seam. Passing a `nextCursor` back never errors.
 */
const LIST_KEYS = {
  page: z.coerce.number<string | number>().int().optional(),
  cursor: z.string().optional(),
  pageSize: z.coerce.number<string | number>().int().optional(),
  sort_by: z.string().optional(),
  sort_order: z.enum(['asc', 'desc']).optional(),
};

/**
 * A list request's query: paging, the sort and the keys its route adds (the include on a list, its filters on a search).
 * Any other key is refused by name (`request.ts`): a list that ignored a filter would answer with every row. `filters`
 * names what the entity's search filters by, so the refusal can say where a filter goes.
 */
export function listQuerySchema<S extends z.ZodRawShape>(keys: S, filters: readonly string[] = []) {
  return requestSchema({ ...LIST_KEYS, ...keys }, filters);
}

/**
 * Gone (HTTP-1), and here so that older generated code says what to run: every controller generated from 0.27 to 0.37.1 hands
 * it to a `ZodValidationPipe` while it loads, and without the name the app stops on a missing export. Reading anything from it refuses; a Zod schema built around it refuses when it parses.
 * An app that got past this would serve its old controllers, which ask nobody for a sign-in. In a controller of your own it
 * is `listQuerySchema({ … })`.
 */
export const ListQuerySchema: never = new Proxy({}, { get: () => refuseOlderGeneratedCode('ListQuerySchema') }) as never;

/** Parsed list query (pre-clamp). Use {@link resolveListQuery} to normalize. */
export type ListQuery = z.infer<z.ZodObject<typeof LIST_KEYS>>;

/**
 * Normalized pagination options resolved from a raw {@link ListQuery}: clamped
 * `page`/`pageSize`, computed `offset`, and a defaulted sort. The generated
 * service's `page` feeds these straight into `repository.list({ limit, offset, ... })`.
 */
export interface ResolvedListQuery {
  page: number;
  pageSize: number;
  /** `(page - 1) * pageSize`. */
  offset: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
  /** Opaque cursor as passed by the caller (v1: not honored — deferred seam). */
  cursor?: string;
}

/**
 * Resolve a raw list query into normalized, clamped pagination options.
 * Defaults: page 1, pageSize 50 (max 200), sort `created_at desc`. An empty
 * `sort_by` (what a form sends for "none") is none.
 */
export function resolveListQuery(query: ListQuery | undefined): ResolvedListQuery {
  const page = clampPage(query?.page);
  const pageSize = clampPageSize(query?.pageSize);
  return {
    page,
    pageSize,
    offset: (page - 1) * pageSize,
    sortBy: query?.sort_by || DEFAULT_SORT_BY,
    sortOrder: query?.sort_order ?? DEFAULT_SORT_ORDER,
    cursor: query?.cursor,
  };
}

/** A `sort_by` that names no column, refused: in the default order the page would look right and not be. */
export function unknownSortColumn(sortBy: string, entity: string): BadRequestError {
  return new BadRequestError(`sort_by '${sortBy}' names no column of ${entity}`, { code: 'unknown_sort_column' });
}

// ============================================================================
// Page envelope (response)
// ============================================================================

/**
 * One page of a paginated list response. EXTENDS the jobs subsystem's minimal
 * `{ items, nextCursor }` shape with the numbered-UI fields:
 *
 *   - `page`       — 1-based page number of THIS page.
 *   - `pageCount`  — total number of pages (`ceil(total / pageSize)`, min 1).
 *   - `total`      — total matching rows (reflects any where-filter).
 *   - `pageSize`   — the (clamped) page size used.
 *   - `nextCursor` — opaque keyset cursor of the LAST row, or `null` on the
 *                    last page / empty result. Contract-stable from day one;
 *                    v1 emits it but fetches by offset.
 */
export interface Page<T> {
  items: T[];
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  nextCursor: string | null;
}

// ============================================================================
// Opaque cursor codec (encodes (createdAt, id))
// ============================================================================

/** Keyset tuple a {@link Page.nextCursor} encodes. */
export interface PageKeyset {
  /** `created_at` of the last row on this page. */
  createdAt: Date;
  /** `id` (UUID) tie-break of the last row on this page. */
  id: string;
}

/**
 * Encode a `(createdAt, id)` keyset into an opaque, base64url cursor. The shape
 * (a JSON tuple) is an implementation detail — never parse it outside this
 * module. Mirrors `encodeKeysetCursor` in the jobs subsystem.
 */
export function encodeCursor(keyset: PageKeyset): string {
  const tuple = [keyset.createdAt.toISOString(), keyset.id];
  return Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
}

/**
 * Decode an opaque cursor back into its `(createdAt, id)` keyset. Returns
 * `null` for a malformed cursor so a caller can treat garbage as "start from
 * the beginning" rather than throw on user-supplied data.
 */
export function decodeCursor(cursor: string): PageKeyset | null {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [iso, id] = parsed;
    if (typeof iso !== 'string' || typeof id !== 'string') return null;
    const createdAt = new Date(iso);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

/**
 * Compute the `nextCursor` for a page of rows: the opaque cursor of the LAST
 * row when more pages remain, else `null`. A row is expected to carry
 * `createdAt: Date` and `id: string` (the default-sort keyset). Rows missing
 * either field yield `null` (cursor not derivable — caller falls back to offset
 * paging, which is the v1 engine anyway).
 *
 * @param rows      the items on this page (already fetched, in sort order)
 * @param hasMore   whether more rows exist beyond this page
 *                  (`offset + rows.length < total`)
 */
export function computeNextCursor(
  rows: ReadonlyArray<unknown>,
  hasMore: boolean,
): string | null {
  if (!hasMore || rows.length === 0) return null;
  const last = rows[rows.length - 1] as { createdAt?: unknown; id?: unknown };
  const createdAt = last?.createdAt;
  const id = last?.id;
  if (!(createdAt instanceof Date) || typeof id !== 'string') return null;
  return encodeCursor({ createdAt, id });
}

/**
 * Assemble a {@link Page} envelope from a fetched page of rows + the total
 * matching count + the resolved query. Computes `pageCount` and `nextCursor`.
 * The single place the envelope shape is constructed, so the generated list
 * use-case stays a thin call.
 */
export function buildPage<T>(
  items: T[],
  total: number,
  resolved: Pick<ResolvedListQuery, 'page' | 'pageSize' | 'offset'>,
): Page<T> {
  const pageCount = total === 0 ? 1 : Math.ceil(total / resolved.pageSize);
  const hasMore = resolved.offset + items.length < total;
  return {
    items,
    page: resolved.page,
    pageCount,
    total,
    pageSize: resolved.pageSize,
    nextCursor: computeNextCursor(items as ReadonlyArray<unknown>, hasMore),
  };
}
