/**
 * What one person may read of a feed, now (SYNC-2, `docs/specs/SYNC-2.md`): asked again on every request, from who is asking,
 * the workspace they act in and the feed's name. Nothing of what comes out is the browser's to say.
 *
 * Which rows is `feedRule`'s answer, from the scope the entity's repository reads under; this decides nothing of its own. It
 * adds one thing: what makes the feed that person's own ({@link ownFeedWhere}).
 */
import { createHash } from 'node:crypto';

import type { PgTable } from 'drizzle-orm/pg-core';

import { requireAnyOf, type AnyOf } from '../access/access';
import { TENANT_LEVEL } from '../access/names';
import type { ReadsCustomFields } from '../base-classes/custom-fields';
import type { TableScope } from '../base-classes/scope-filters';
import { MissingTenantIdError, namesUser, personSignedIn, type RequesterContext } from '../base-classes/tenant-context';
import { BadRequestError, NotFoundError, UnauthorizedError, type AppError, type AppErrorOptions } from '../errors';
import { createLogger } from '../logger';
import { feedRule, FeedRefusedError, type FeedRefusal } from './feed-rule';

const logger = createLogger('sync');

/** One feed, as `<generated>/sync/feeds.ts` lists it. */
export interface FeedDefinition {
  readonly id: string;
  /** The table and who may read which of its rows: the relations manifest's own. */
  readonly scope: TableScope<PgTable>;
  /** The SQL columns it carries. */
  readonly columns: readonly string[];
  readonly load: FeedLoad;
  /** What reads it, as its service asks: one of these is enough, and a list goes together. Printed by the generator; nothing here adds to it. */
  readonly permissions: AnyOf<string>;
  /** What reads a row's custom fields, for an entity that has them: the server puts them in (`./feed-fields`). */
  readonly fields?: ReadsCustomFields;
}
export type Feeds = Readonly<Record<string, FeedDefinition>>;

/** `whole`: the browser loads every row of the feed. `on_demand`: only the rows a screen asks for. */
export type FeedLoad = 'whole' | 'on_demand';

/** How a feed is read, by how it is loaded: what Electric is asked to give of its log, and what a subset may name. */
const LOADS: Readonly<Record<FeedLoad, (columns: readonly string[]) => Pick<OpenFeed, 'log' | 'queryableColumns'>>> = {
  whole: () => ({ log: 'full' }),
  // The rows come by subsets, and the log has only what changes.
  on_demand: (columns) => ({ log: 'changes_only', queryableColumns: columns }),
};

/** Why a feed asked for can't be read, and what the caller is told. */
export const FEED_REFUSALS = {
  unknown_feed: { refusal: NotFoundError, message: 'there is no such feed' },
  workspace_required: { refusal: BadRequestError, message: 'its rows belong to a workspace: name the one workspace this request acts in' },
  not_available: { refusal: NotFoundError, message: 'it cannot be opened' },
} as const satisfies Readonly<Record<string, { refusal: new (message: string, options: AppErrorOptions) => AppError; message: string }>>;
export type RefusedReason = keyof typeof FEED_REFUSALS;

const refused = (reason: RefusedReason): AppError => new FEED_REFUSALS[reason].refusal(FEED_REFUSALS[reason].message, { code: reason });

/** What each refusal of the rule's printer is to a caller. One it gains later doesn't compile until it is here. */
const REASON_OF: Readonly<Record<FeedRefusal, RefusedReason>> = {
  every_tenant: 'workspace_required',
  system_partition: 'workspace_required',
  user_tracking: 'not_available',
  names_nobody: 'not_available',
  incomplete_scope: 'not_available',
};

/** The path the feeds are read at, beside the entities' routes. */
export const SHAPE_PATH = '/sync/shape';

/** Somebody: a requester that says who it is. `userId` is optional on one, and an app may set one for every request, signed in or not. */
export type SignedIn = RequesterContext & { readonly userId: string };

/** The feeds' one refusal of nobody. */
export const nobodySignedIn = (): UnauthorizedError => new UnauthorizedError('sign in to open a feed', { code: 'unauthenticated' });

/**
 * The person asking, or a 401. Whether anybody is, is `namesUser`'s to say, as on every way in: a blank id is nobody, and so is
 * a role with no person. An id that names no person (a job's actor, the app's own) is nobody here too: it would be one reader for
 * everybody who comes in under it.
 */
export function signedIn(requester: RequesterContext | undefined): SignedIn {
  if (!namesUser(requester) || personSignedIn(requester) === undefined) throw nobodySignedIn();
  return requester;
}

/** A feed as one person reads it: what Electric is asked for, but for the place they have read to. */
export interface OpenFeed {
  readonly id: string;
  readonly table: string;
  /** The rule, and what makes the feed this person's own. */
  readonly where: string;
  /** The values of the rule's `$1`, `$2`, … */
  readonly params: Readonly<Record<string, string>>;
  /** The SQL columns the feed carries. */
  readonly columns: readonly string[];
  /**
   * Which of Electric's two logs. To Electric each is a feed of its own, so it follows from the feed and is never the reader's to
   * choose: whoever could ask for both would make twice the feeds.
   */
  readonly log: 'full' | 'changes_only';
  /** The columns a subset may filter and sort by. Absent: the feed is read whole, and a subset is refused. */
  readonly queryableColumns?: readonly string[];
}

/**
 * How long a person's feed stays the same one: in it they can read back all that happened in it since they first opened it. A
 * shorter one leaves less to read back, and makes more feeds.
 */
export const FEED_WINDOW_MS = 4 * 60 * 60 * 1000;

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** The window `now` is in, for this person. Each person's start at a time of their own, so not everybody's feeds turn at once. */
function windowOf({ userId }: SignedIn, now: Date): number {
  const shift = digest(`window ${userId}`).readUIntBE(0, 6) % FEED_WINDOW_MS;
  return Math.floor((now.getTime() + shift) / FEED_WINDOW_MS);
}

/**
 * What makes a feed one person's own, for one window. The person is what keeps it apart from a colleague's, who has the same
 * rule: without them here, whoever opens a feed reads what was deleted before they came. A digest, so that no id stands in it.
 */
const markOf = ({ userId, tenantId }: SignedIn, feed: string, window: number): string =>
  digest(JSON.stringify([userId, tenantId ?? null, feed, window])).toString('base64url').slice(0, 22);

/**
 * The `where` Electric is asked with: the rule, and beside it something always true that only this feed says. Electric keeps one
 * log for each rule and gives all of it to whoever asks from the start; with a mark of its own the feed has a log of its own,
 * which begins when it is first opened.
 */
export function ownFeedWhere(rule: string | null, mark: string): string {
  // It goes into SQL as text.
  if (!/^[A-Za-z0-9_-]{16,}$/.test(mark)) throw new Error("A feed's own mark holds letters, digits, '-' and '_', and at least 16 of them.");
  const own = `'${mark}' = '${mark}'`;
  return rule === null ? own : `(${rule}) AND ${own}`;
}

export interface OpenFeedInput {
  readonly feeds: Feeds;
  /** The feed's name, as the request says it. */
  readonly id: string;
  readonly requester: SignedIn;
  readonly now: Date;
}

/**
 * The feed called `id` as `requester` reads it now, or why not: a {@link FEED_REFUSALS} error, whose `code` is the reason. The one
 * place that says who may read what of a feed, asked on every request: a rule about it belongs here, and nowhere else.
 */
export function openFeed({ feeds, id, requester, now }: OpenFeedInput): OpenFeed {
  // Own keys only: `constructor` names no feed.
  const feed = Object.hasOwn(feeds, id) ? feeds[id] : undefined;
  if (feed === undefined) throw refused('unknown_feed');
  // `not_granted`, in a service's own words. Every row of the tenant, because a feed sends all its rule allows: a grant for some isn't enough.
  requireAnyOf(requester, feed.permissions, (levels) => levels.has(TENANT_LEVEL));
  try {
    const { table, where, params } = feedRule(feed.scope, requester, feed.id);
    const own = ownFeedWhere(where, markOf(requester, feed.id, windowOf(requester, now)));
    return { id: feed.id, table, where: own, params, columns: feed.columns, ...LOADS[feed.load](feed.columns) };
  } catch (error) {
    if (error instanceof MissingTenantIdError) throw refused('workspace_required');
    if (!(error instanceof FeedRefusedError)) throw error;
    const reason = REASON_OF[error.refusal];
    // The caller can fix a missing workspace. The rest is the project's to fix, so the server says it.
    if (reason === 'not_available') logger.warn(error.message);
    throw refused(reason);
  }
}
