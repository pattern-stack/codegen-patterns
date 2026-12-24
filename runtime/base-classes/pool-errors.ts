/**
 * A connection the server cuts is logged, not fatal. `pg` emits `error` for it,
 * and Node ends the process where nobody listens.
 *
 * Both listeners are needed. While a transaction holds a connection the pool has
 * taken its own listener off it, so only one on the connection hears the cut; and
 * an idle cut is re-emitted by the pool, which needs a listener of its own.
 */
import { createLogger } from '../logger';

const logger = createLogger('Database');

/** What is used of a connection and of a `pg` pool: no `pg` import. */
interface Connection {
  on(event: 'error', listener: (error: unknown) => void): unknown;
}
interface Pool {
  readonly idleCount: number;
  connect(): unknown;
  on(event: 'acquire', listener: (client: Connection) => void): unknown;
  on(event: 'error', listener: (error: unknown, client?: Connection) => void): unknown;
}

const listening = new WeakSet<object>();
const heard = new WeakSet<object>();
const told = new WeakSet<object>();

/**
 * Once per connection: an idle cut reaches the connection and the pool both. `pg`
 * names the connection; another emitter of a pool's `error` might not.
 */
function tell(client: Connection | undefined, error: unknown): void {
  if (client) {
    if (told.has(client)) return;
    told.add(client);
  }
  logger.error(`A database connection was cut${why(error)}; the pool opens another when it needs one.`);
}

/**
 * ` (code: message)`, as text on one line. Never the error object: `pg` puts the whole connection on it
 * (host, user, database, secret key), which a logger would print or keep.
 */
function why(error: unknown): string {
  const { message = error, code } = (error ?? {}) as { message?: unknown; code?: unknown };
  const said = [code, message].filter((part) => typeof part === 'string' && part !== '').join(': ');
  return said === '' ? '' : ` (${said.replace(/\s+/g, ' ')})`;
}

function isPool(value: unknown): value is Pool {
  const pool = value as Partial<Pool> | null | undefined;
  return typeof pool?.on === 'function' && typeof pool.connect === 'function' && typeof pool.idleCount === 'number';
}

/** Listen for cut connections on a `pg` pool, once. Anything else is left alone. */
export function logCutConnections(pool: unknown): void {
  if (!isPool(pool) || listening.has(pool)) return;
  listening.add(pool);
  // `acquire` comes before a connection is handed out, while the pool's own listener is still on it: it
  // reaches a connection the pool had already, and leaves no moment with nobody listening.
  pool.on('acquire', (client) => {
    if (heard.has(client)) return;
    heard.add(client);
    client.on('error', (error) => tell(client, error));
  });
  pool.on('error', (error, client) => tell(client, error));
}
