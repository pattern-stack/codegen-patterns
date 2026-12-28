/**
 * One request of a feed, from who is asking to Electric's answer (SYNC-2): what both HTTP targets mount (`./hono`, `./nest`).
 */
import type { RequesterContext } from '../base-classes/tenant-context';
import { AppError, BadRequestError, errorBody } from '../errors';
import { createFeedFields, type FeedFieldsOptions } from './feed-fields';
import { createShapeGateway, json, unavailable } from './gateway';
import { openFeed, signedIn, type OpenFeed } from './open-feed';
import { electricSecretProblem } from './setting-checks';

/** The `sync` settings, as they are loaded. */
export interface FeedSettings {
  readonly electricUrl: string;
  readonly electricSecret: string | undefined;
  /** `true` says that Electric runs with no secret. */
  readonly electricInsecure: string | undefined;
}

export interface FeedServerOptions extends FeedFieldsOptions {
  readonly settings: FeedSettings;
  readonly now?: () => Date;
}

/** Who is asking by now: the requester, or the refusal this way in has for them. */
export type AskedAgain = { readonly requester: RequesterContext | undefined } | { readonly refusal: Response };

/** Who is asking. */
export interface Asking {
  /** This request's own, looked up for it as for any other route's. */
  readonly requester: RequesterContext | undefined;
  /**
   * The same look-up once more, for a request that has waited since. Null when there is none to make: a step of the app's own has
   * said who it is.
   */
  readonly again: (() => Promise<AskedAgain>) | null;
}

/**
 * Answers a feed's request, a refusal included, for whoever is asking. `gone` aborts when the caller leaves. What it throws is a crash.
 */
export type FeedServer = (request: Request, asking: Asking, gone?: AbortSignal) => Promise<Response>;

/**
 * How old the look-up of who is asking may be when rows go out. A waiting request is older than this, but for a change that comes
 * at once: that one is under way no longer than any other route's request is, and costs no second look-up where changes come fast.
 */
export const LOOK_UP_HOLDS_MS = 1_000;

/** Whether an answer may hold rows. Electric says so when a wait ended with nothing; anything it doesn't say is taken for rows. */
const mayHoldRows = ({ status, headers }: Response): boolean => status === 200 && headers.get('electric-has-data') !== 'false';

/** Whether two are the same rows of the same feed. */
const sameRows = (one: OpenFeed, other: OpenFeed): boolean => one.where === other.where && JSON.stringify(one.params) === JSON.stringify(other.params);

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
export function createFeedServer({ feeds, db, turnLapsesMs, settings, stopping, now = () => new Date() }: FeedServerOptions): FeedServer {
  const problem = electricSecretProblem(settings);
  if (problem !== null) throw new Error(`ELECTRIC_SECRET: ${problem}.`);
  const gateway = createShapeGateway({ ...settings, stopping });
  const putFieldsIn = createFeedFields({ feeds, db, turnLapsesMs, stopping });
  return async (request, { requester, again }, gone) => {
    const lookedUp = performance.now();
    try {
      const person = signedIn(requester);
      const id = named(request);
      const moment = now();
      const opened = openFeed({ feeds, id, requester: person, now: moment });
      // `openFeed` has refused a name that is none of them.
      const answer = await putFieldsIn(await gateway(request, opened, gone), feeds[id]!, person, gone === undefined ? [request.signal] : [request.signal, gone]);
      if (again === null || !mayHoldRows(answer) || performance.now() - lookedUp < LOOK_UP_HOLDS_MS) return answer;

      // They may have been taken out, or have lost the right, while this waited: then the change is not for them any more.
      let theirs = false;
      try {
        const asked = await again();
        if ('refusal' in asked) return asked.refusal;
        // At the same moment, so that a window that has turned since makes no difference.
        theirs = sameRows(opened, openFeed({ feeds, id, requester: signedIn(asked.requester), now: moment }));
        // Somebody still, but in another workspace, or under another rule: their next request opens the feed that is theirs now.
        return theirs ? answer : unavailable();
      } finally {
        // Lets go of Electric.
        if (!theirs) void answer.body?.cancel().catch(() => undefined);
      }
    } catch (error) {
      if (error instanceof AppError) return json(error.status, errorBody(error));
      throw error;
    }
  };
}
