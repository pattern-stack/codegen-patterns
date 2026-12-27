/**
 * The mint (SYNC-2, `docs/specs/SYNC-2.md`): a browser asks for feeds by name, and gets a token for each one it may read.
 * Which rows is `feedRule`'s answer, from the scope the entity's repository reads under; this decides nothing of its own.
 *
 * **Every feed asked for is in exactly one of `tokens` and `refused`,** so a client never waits for one that will not come.
 */
import type { PgTable } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import type { TableScope } from '../base-classes/scope-filters';
import { MissingTenantIdError, type RequesterContext } from '../base-classes/tenant-context';
import { BadRequestError, UnauthorizedError } from '../errors';
import { createLogger } from '../logger';
import { feedRule, FeedRefusedError, type FeedRefusal } from './feed-rule';
import type { FeedSigner, SignedShape } from './feed-token';

const logger = createLogger('sync');

/** One feed, as `<generated>/sync/feeds.ts` lists it. */
export interface FeedDefinition {
  readonly id: string;
  /** The table and who may read which of its rows: the relations manifest's own. */
  readonly scope: TableScope<PgTable>;
  /** The SQL columns it carries. */
  readonly columns: readonly string[];
  readonly load: FeedLoad;
  /** The permissions that read it, every one needed: a link takes both its ends'. Data only, until permissions are checked. */
  readonly permissions: readonly string[];
}
export type Feeds = Readonly<Record<string, FeedDefinition>>;

/** `whole`: the browser loads every row of the feed. `on_demand`: only the rows a screen asks for. */
export type FeedLoad = 'whole' | 'on_demand';

/** What a token lets its holder ask for beyond the feed itself, by how the feed is loaded. */
const QUERYABLE: Readonly<Record<FeedLoad, (columns: readonly string[]) => Pick<SignedShape, 'queryableColumns'>>> = {
  whole: () => ({}),
  on_demand: (columns) => ({ queryableColumns: [...columns] }),
};

/** Why a feed asked for has no token, and what the caller is told. */
export const FEED_REFUSALS = {
  unknown_feed: 'there is no such feed',
  workspace_required: 'its rows belong to a workspace: name the one workspace this request acts in',
  not_available: 'it cannot be opened',
} as const;
export type RefusedReason = keyof typeof FEED_REFUSALS;

/** What each refusal of the rule's printer is to a caller. One it gains later doesn't compile until it is here. */
const REASON_OF: Readonly<Record<FeedRefusal, RefusedReason>> = {
  every_tenant: 'workspace_required',
  system_partition: 'workspace_required',
  user_tracking: 'not_available',
  incomplete_scope: 'not_available',
};

export interface FeedToken {
  readonly token: string;
  /** Where to open the feed, from the API's root: the caller puts in front what it puts before every other route. */
  readonly url: string;
  /** ISO 8601. */
  readonly expiresAt: string;
}
export interface FeedRefused {
  readonly reason: RefusedReason;
  readonly message: string;
}
export interface MintedFeeds {
  readonly tokens: Readonly<Record<string, FeedToken>>;
  readonly refused: Readonly<Record<string, FeedRefused>>;
}

/** The most feeds one request may ask for. */
export const MAX_FEEDS = 100;

const RequestSchema = z.strictObject({
  feeds: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_FEEDS)
    .refine((ids) => new Set(ids).size === ids.length, { error: 'names a feed twice' }),
});

/** The feeds a `POST /sync/tokens` body names, or a 400. */
export function requestedFeeds(body: unknown): string[] {
  const parsed = RequestSchema.safeParse(body);
  if (parsed.success) return parsed.data.feeds;
  const [issue] = parsed.error.issues;
  throw new BadRequestError(
    `send { "feeds": [...] }, 1 to ${MAX_FEEDS} feed names, each once: ${issue!.path.join('.') || 'the body'}: ${issue!.message}`,
    { code: 'bad_feed_list' },
  );
}

/** The path the gateway is mounted at, from the API's root. */
export const SHAPE_PATH = '/sync/shape';
/** The path the mint is mounted at. */
export const TOKENS_PATH = '/sync/tokens';

/** A requester that says who it is. `userId` is optional on one, and an app may set one for every request, signed in or not. */
export type SignedIn = RequesterContext & { readonly userId: string };
const isSignedIn = (requester: RequesterContext | undefined): requester is SignedIn => !!requester?.userId;

export interface MintInput {
  readonly feeds: Feeds;
  /** The feeds asked for ({@link requestedFeeds}). */
  readonly ids: readonly string[];
  /** Somebody: a requester that names nobody is refused before this ({@link createFeedMint}). */
  readonly requester: SignedIn;
  readonly signer: FeedSigner;
  readonly now: Date;
}

export async function mintFeeds({ feeds, ids, requester, signer, now }: MintInput): Promise<MintedFeeds> {
  const user = await signer.digest(JSON.stringify([requester.userId, requester.tenantId ?? null]));
  const tokens: [string, FeedToken][] = [];
  const refused: [string, FeedRefused][] = [];
  for (const id of ids) {
    // Own keys only: `constructor` names no feed.
    const feed = Object.hasOwn(feeds, id) ? feeds[id] : undefined;
    const opened = feed === undefined ? 'unknown_feed' : shapeOf(feed, requester);
    if (typeof opened === 'string') {
      refused.push([id, { reason: opened, message: FEED_REFUSALS[opened] }]);
      continue;
    }
    const { token, expiresAt } = await signer.sign(id, opened, now);
    const rule = await signer.digest(JSON.stringify(opened));
    const url = `${SHAPE_PATH}?${new URLSearchParams({ feed: id, u: user, d: rule })}`;
    tokens.push([id, { token, url, expiresAt: expiresAt.toISOString() }]);
  }
  return { tokens: Object.fromEntries(tokens), refused: Object.fromEntries(refused) };
}

/** What this caller may read of the feed, or why nothing. */
function shapeOf(feed: FeedDefinition, requester: RequesterContext): SignedShape | RefusedReason {
  try {
    const { table, where, params } = feedRule(feed.scope, requester, feed.id);
    return { table, where, params: { ...params }, columns: [...feed.columns], ...QUERYABLE[feed.load](feed.columns) };
  } catch (error) {
    if (error instanceof MissingTenantIdError) return 'workspace_required';
    if (!(error instanceof FeedRefusedError)) throw error;
    const reason = REASON_OF[error.refusal];
    // The caller can fix a missing workspace. The rest is the project's to fix, so the server says it.
    if (reason === 'not_available') logger.warn(error.message);
    return reason;
  }
}

/** The mint as both HTTP targets call it: who is asking is an argument, and with nobody, or a requester that names nobody, it is a 401. */
export function createFeedMint({ feeds, signer, now = () => new Date() }: { feeds: Feeds; signer: FeedSigner; now?: () => Date }) {
  return async (body: unknown, requester: RequesterContext | undefined): Promise<MintedFeeds> => {
    if (!isSignedIn(requester)) throw new UnauthorizedError('sign in to open a feed', { code: 'unauthenticated' });
    return mintFeeds({ feeds, ids: requestedFeeds(body), requester, signer, now: now() });
  };
}
