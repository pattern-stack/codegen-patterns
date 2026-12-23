/**
 * The two halves of the feeds' server from an app's settings (SYNC-2): the mint and the gateway, made once at startup, over
 * one secret. Each HTTP target mounts them (`./hono`, `./nest`).
 */
import { createShapeGateway, type ShapeGateway } from './gateway';
import { feedSigner } from './feed-token';
import { createFeedMint, type Feeds } from './tokens';

/** The `sync` settings, as they are loaded. */
export interface FeedSettings {
  readonly electricUrl: string;
  readonly electricSecret: string | undefined;
  readonly tokenSecret: string;
}

export interface FeedServer {
  readonly mint: ReturnType<typeof createFeedMint>;
  readonly shape: ShapeGateway;
}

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

/** Throws when a setting could not serve a feed, so the app doesn't start. */
export function createFeedServer({ feeds, settings }: { feeds: Feeds; settings: FeedSettings }): FeedServer {
  return { mint: createFeedMint({ feeds, signer: feedSigner(settings.tokenSecret) }), shape: createShapeGateway(settings) };
}
