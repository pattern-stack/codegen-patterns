/**
 * Auth subsystem — `IOAuthStateStore` port.
 *
 * Keeps what a connect needs until its callback. Generic across providers. The
 * store mints opaque state tokens at /connect time and single-use consumes them
 * at /callback time, returning the original record. The state says whose connect
 * it is, and in which tenant; `browserKeyHash` ties it to the browser that started it (AUTH-1,
 * `../runtime/oauth-connect.ts`, which both routes go through).
 *
 * Concrete backends live under `../backends/`:
 *   - `state-store.memory-backend.ts` — in-process Map (tests/dev).
 *   - `state-store.drizzle-backend.ts` — Postgres (prod).
 *
 * Semantics:
 *   - `generate(record)` → returns an opaque state token; record is stored
 *     under that token until consumed or until TTL expires.
 *   - `consume(state)`   → atomically deletes the entry and returns the
 *     record. Throws on missing, expired, or replayed state. Never returns
 *     null — a missing/expired state is a CSRF signal.
 */
export interface OAuthStateRecord {
  userId: string;
  /**
   * The tenant the connect was started in, which its account is saved in. Keep it as given: `null` is the partition with
   * no tenant, and `undefined` says that none was named. Not optional, so that `tsc` names a store that forgets it.
   */
  tenantId: string | null | undefined;
  /**
   * The access roles the person had there, which their account is saved with (ACCESS-2b-2). Keep it as given: `[]` is a
   * person with no role, and `undefined` gives them the app's default one. Not optional, for the same reason.
   */
  roles: readonly string[] | undefined;
  /** Optional post-callback redirect: a path on this site, checked before it is stored. */
  redirect?: string;
  /** The hash of the key the browser holds in its cookie. Keep it as given: a record without it is refused. */
  browserKeyHash: string;
}

export interface IOAuthStateStore {
  /** How long a state lives, in milliseconds. The browser's cookie lives as long. */
  readonly ttlMs: number;
  /** Mint an opaque state token bound to `record`. Single-use. */
  generate(record: OAuthStateRecord): Promise<string>;
  /**
   * Atomically consume `state`, returning the bound record. Throws on
   * missing / expired / replayed state.
   */
  consume(state: string): Promise<OAuthStateRecord>;
}

/**
 * Thrown by `IOAuthStateStore.consume` when the state token is unknown,
 * expired, or has already been consumed (replay attempt).
 */
export class OAuthStateError extends Error {
  constructor(
    message: string,
    public readonly reason: 'missing' | 'expired',
  ) {
    super(message);
    this.name = 'OAuthStateError';
  }
}
