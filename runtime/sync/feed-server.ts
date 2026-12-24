/**
 * One request of a feed, from who is asking to Electric's answer (SYNC-2): what both HTTP targets mount (`./hono`, `./nest`).
 */
import type { RequesterContext } from '../base-classes/tenant-context';
import { AppError, BadRequestError, errorBody } from '../errors';
import { allowedOrigins, foreignPage } from '../http/origin';
import { createShapeGateway, json } from './gateway';
import { openFeed, signedIn, type Feeds } from './open-feed';
import { electricSecretProblem } from './setting-checks';

/** The `sync` settings, as they are loaded. */
export interface FeedSettings {
  readonly electricUrl: string;
  readonly electricSecret: string | undefined;
  /** `true` says that Electric runs with no secret. */
  readonly electricInsecure: string | undefined;
  /** The pages on other origins that may read the feeds. None: only the app's own. */
  readonly origins: string | undefined;
}

export interface FeedServerOptions {
  readonly feeds: Feeds;
  readonly settings: FeedSettings;
  readonly now?: () => Date;
}

/**
 * Answers a feed's request, a refusal included, for whoever is asking: `requester` is this request's own, looked up for it as for
 * any other route's. `gone` aborts when the caller leaves. What it throws is a crash.
 */
export type FeedServer = (request: Request, requester: RequesterContext | undefined, gone?: AbortSignal) => Promise<Response>;

/** A connection that says when it closes: a Node `Socket`. */
export interface Closing {
  /** It has closed already, and says so to nobody who asks later. */
  readonly destroyed?: boolean;
  once(event: 'close', heard: () => void): unknown;
}
const hungUp = new WeakMap<Closing, AbortSignal>();

/**
 * Aborts when the caller's connection closes: what tells the gateway to let go of Electric. On a Node server under Bun the
 * socket is the only one to say it. One listener for each connection, however many requests it carries.
 */
export function hangUp(connection: Closing): AbortSignal {
  // The caller left while an earlier step was at work.
  if (connection.destroyed) return AbortSignal.abort();
  const known = hungUp.get(connection);
  if (known !== undefined) return known;
  const closed = new AbortController();
  connection.once('close', () => closed.abort());
  hungUp.set(connection, closed.signal);
  return closed.signal;
}

/** The feed a request names. */
function named(request: Request): string {
  const [id, second] = new URL(request.url).searchParams.getAll('feed');
  if (!id || second !== undefined) throw new BadRequestError('name one feed: ?feed=<name>', { code: 'feed_required' });
  return id;
}

/** Throws when a setting could not serve a feed, so the app doesn't start. */
export function createFeedServer({ feeds, settings, now = () => new Date() }: FeedServerOptions): FeedServer {
  const problem = electricSecretProblem(settings);
  if (problem !== null) throw new Error(`ELECTRIC_SECRET: ${problem}.`);
  const gateway = createShapeGateway(settings);
  const origins = allowedOrigins(settings.origins);
  return async (request, requester, gone) => {
    try {
      const foreign = foreignPage(request.headers, origins);
      if (foreign !== null) throw foreign;
      const person = signedIn(requester);
      return await gateway(request, openFeed({ feeds, id: named(request), requester: person, now: now() }), gone);
    } catch (error) {
      if (error instanceof AppError) return json(error.status, errorBody(error));
      throw error;
    }
  };
}
