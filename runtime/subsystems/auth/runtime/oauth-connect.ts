/**
 * An OAuth connect is finished by the browser that started it, and by the person who did (AUTH-1, `docs/specs/AUTH-1.md`).
 *
 * The `state` says whose connect a callback finishes. It does not say who arrived with it: somebody who was sent the
 * provider's link and approved would have their account saved into the starter's connection. So a connect also gives
 * its browser a random key, in a cookie, keeps the key's hash with the state, and takes a callback only from a browser
 * that holds the key. A browser can change hands in between, so somebody else who is signed in by then is refused too.
 *
 * Framework-free: a route passes strings in and puts the returned `Set-Cookie` lines on its answer. The Nest
 * `AuthController` is one caller; a pattern-stack route has the same arguments in its `auth` system (`oauthState`,
 * `callbackUrl(provider)`). The errors are the application's own (`runtime/errors.ts`), answered as any other.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isTheAppItself, namesNobody, namesUser, personSignedIn, tryGetRequester, type RequesterContext } from '../../../base-classes/tenant-context';
import { BadRequestError, ForbiddenError } from '../../../errors';
import { createLogger } from '../../../logger';
import { personRequired } from '../../../requester';
import {
  OAuthStateError,
  type IOAuthStateStore,
  type OAuthStateRecord,
} from '../protocols/oauth-state-store';

const logger = createLogger('OAuthConnect');

export interface OAuthConnectStart {
  /** The provider's slug. */
  provider: string;
  /** Where the provider sends the browser back (`oauthCallbackUrl`): its host is the one the cookie is for. */
  callbackUrl: string;
  /** Whose connection this will be. */
  userId: string;
  /** Where to send the browser at the end, as the request gave it: a path on this site, or nothing. */
  redirect?: unknown;
}

export interface OAuthConnectCallback {
  provider: string;
  callbackUrl: string;
  /** The `state` the provider sent back. */
  state: string;
  /** The request's `Cookie` header. */
  cookies: string | undefined;
}

export interface OAuthConnectFinished extends Pick<OAuthStateRecord, 'userId' | 'redirect'> {
  /**
   * Who to save the account as, through the access step: `access.runAs(storeAs, …)`. Always the person who started the
   * connect, in the tenant and with the roles they had there.
   */
  storeAs: RequesterContext;
}

/**
 * Starts a connect: stores its state, with the tenant it is started in and the person's roles there, and returns it with the `Set-Cookie` line that must
 * go on the answer sending the browser to the provider. A `redirect` that is not a path on this site is refused before
 * anything is stored. So is a `userId` that is not the requester's: that connect's callback would always be refused, after
 * the person had approved; and a requester with a role and no person (an API key) has no account to connect. So is somebody who
 * acts as `userId` (`RequesterContext.actedBy`): the account is the one their browser is signed in to, theirs. Call it inside
 * the requester: with none there is no tenant or role to keep and no user to compare.
 */
export async function startOAuthConnect(
  store: IOAuthStateStore,
  { provider, callbackUrl, userId, redirect }: OAuthConnectStart,
): Promise<{ state: string; setCookie: string }> {
  const path = redirect === undefined ? undefined : pathOnThisSite(redirect);
  const requester = tryGetRequester();
  if (namesSomebodyElse(requester, userId)) {
    if (!namesUser(requester)) throw personRequired();
    throw new Error(
      'An OAuth connect is started for one user while the requester is another. Pass the `userId` of the requester that the ' +
        'connect route runs as.',
    );
  }
  if (somebodyActsAs(userId)) {
    throw new ForbiddenError(
      'you are acting as somebody else, and this would save your own account as theirs: stop acting as them to connect yours, or have them connect it',
      { code: 'acting_as_another' },
    );
  }
  const browserKey = randomBytes(32).toString('base64url');
  const state = await store.generate({
    userId,
    tenantId: requester?.tenantId,
    roles: requester?.roles,
    redirect: path,
    browserKeyHash: browserKeyHash(provider, browserKey),
  });
  return { state, setCookie: cookieLine(state, callbackUrl, browserKey, Math.ceil(store.ttlMs / 1000)) };
}

/**
 * Finishes a connect: takes its state, which works once, and says whose connection it is. Refuses a state that is
 * unknown, expired or used, a browser that does not hold the connect's key, and anybody signed in who did not start
 * it or who only acts as the starter, all with the same 403. Call it before the provider: a refused callback must not exchange its code.
 */
export async function finishOAuthConnect(
  store: IOAuthStateStore,
  { provider, callbackUrl, state, cookies }: OAuthConnectCallback,
): Promise<OAuthConnectFinished> {
  let record: OAuthStateRecord;
  try {
    record = await store.consume(state);
  } catch (err) {
    if (err instanceof OAuthStateError) throw refused(provider, STATE_REFUSED[err.reason]);
    throw err;
  }
  const browserKey = cookieValue(cookies, cookieName(state, callbackUrl));
  if (browserKey === undefined) {
    throw refused(
      provider,
      `the browser has no cookie from it. If every connect is refused, they start on another host than the callback's, ` +
        `or over http: they must start on ${new URL(callbackUrl).origin}`,
    );
  }
  if (!sameHash(browserKeyHash(provider, browserKey), record.browserKeyHash)) {
    throw refused(provider, "the key in the browser's cookie is not this connect's");
  }
  return { userId: record.userId, redirect: record.redirect, storeAs: starter(provider, record) };
}

/**
 * The requester an account is saved as: the starter, in the tenant the connect was started in and with the roles they had
 * there (ACCESS-2b-2), signed in when they come back or not. Nothing of the callback's requester is used: it may name another
 * tenant, whose jobs would read the connection, and roles that hold only there.
 *
 * Somebody else who is signed in is refused here and not left to the row scope, which lets an org admin or a superuser
 * write the starter's connection.
 */
function starter(provider: string, { userId, tenantId, roles }: OAuthStateRecord): RequesterContext {
  if (namesSomebodyElse(tryGetRequester(), userId)) {
    throw refused(provider, 'somebody else is signed in than the person who started it');
  }
  if (somebodyActsAs(userId)) {
    throw refused(provider, 'whoever is signed in is acting as the person who started it');
  }
  return { userId, ...(tenantId === undefined ? {} : { tenantId }), ...(roles === undefined ? {} : { roles }) };
}

/** Whether somebody is asking who isn't `userId`: another person, or a key with a role and no person. A tenant alone and the app's own work are nobody. */
function namesSomebodyElse(requester: RequesterContext | undefined, userId: string): boolean {
  if (requester === undefined || namesNobody(requester) || isTheAppItself(requester)) return false;
  // An id that names the app and no person (`personSignedIn`) is nobody's either.
  return namesUser(requester) ? personSignedIn(requester) !== undefined && requester.userId !== userId : true;
}

/** Whether the person at the browser is another than `userId`, and says so: an admin who acts as them. */
function somebodyActsAs(userId: string): boolean {
  const actedBy = tryGetRequester()?.actedBy;
  return !!actedBy && actedBy !== userId;
}

/** The `Set-Cookie` line that removes a connect's cookie: for every callback that names a state, refused or not. */
export function forgetOAuthConnect({ callbackUrl, state }: Pick<OAuthConnectCallback, 'callbackUrl' | 'state'>): string {
  return cookieLine(state, callbackUrl, '', 0);
}

/** What the log says of a state the store refused. The error's own message may be another store's, and hold the state. */
const STATE_REFUSED: Readonly<Record<OAuthStateError['reason'], string>> = {
  missing: 'its state is unknown or already used',
  expired: 'its state has expired',
};

/** One answer for every reason, so it tells nobody whether a state was real. The log has the reason, and no secret. */
function refused(provider: string, reason: string): ForbiddenError {
  logger.warn(`refused the callback of a '${provider}' connect: ${reason}`);
  return new ForbiddenError(
    'this connect was started in another browser or by somebody else, or it has expired or been used: start the connect again',
    { code: 'oauth_connect_refused' },
  );
}

/** The provider is in the hash, so a state made for one provider can't be finished at another's callback. */
function browserKeyHash(provider: string, browserKey: string): string {
  return sha256(`${provider}\n${browserKey}`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** In constant time. `kept` comes from a store the app may have written, so a record without a hash is refused too. */
function sameHash(given: string, kept: string | undefined): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(kept ?? '')];
  return a.length === b.length && timingSafeEqual(a, b);
}

const overHttps = (callbackUrl: string): boolean => new URL(callbackUrl).protocol === 'https:';

/**
 * One cookie per connect, named after its state, so two connects at once both finish. Over https the name starts with
 * `__Host-`, which a browser takes only from this host itself: another subdomain can't plant a key of its own.
 */
function cookieName(state: string, callbackUrl: string): string {
  return `${overHttps(callbackUrl) ? '__Host-' : ''}oauth-connect-${sha256(state).slice(0, 16)}`;
}

/** `Path=/` is what `__Host-` requires. `Lax`, not `Strict`: the provider sends the browser back from its own site. */
function cookieLine(state: string, callbackUrl: string, value: string, maxAgeSec: number): string {
  const secure = overHttps(callbackUrl) ? '; Secure' : '';
  return `${cookieName(state, callbackUrl)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

/**
 * Without the spaces and tabs a header may put around a cookie, and nothing else. `trim()` also drops characters that
 * are part of the name to a browser, such as U+00A0: another subdomain may set that name, and it would pass for ours.
 */
const trimmed = (text: string): string => text.replace(/^[ \t]+|[ \t]+$/g, '');

function cookieValue(cookies: string | undefined, name: string): string | undefined {
  for (const pair of (cookies ?? '').split(';')) {
    const [key, ...value] = pair.split('=');
    if (trimmed(key!) === name) return trimmed(value.join('='));
  }
  return undefined;
}

/** Any origin does: it stands for "this site" while the value is read. */
const THIS_SITE = 'http://this-site.invalid';

/**
 * `redirect` as a path on this site, or a 400. It is read by a URL parser, as the browser will read it, because
 * `//host`, `/\host` and `/<tab>/host` all name another host. What is returned is what the parser made of it.
 */
function pathOnThisSite(redirect: unknown): string {
  if (typeof redirect === 'string' && redirect.startsWith('/')) {
    const url = parsed(redirect);
    const path = url?.href.slice(THIS_SITE.length);
    // `/.//host` stays on this site, but the path a parser makes of it is `//host`, which would not.
    if (url?.origin === THIS_SITE && path && !path.startsWith('//')) return path;
  }
  throw new BadRequestError('redirect must be a path on this site, such as /settings/connections', {
    code: 'redirect_not_a_path',
  });
}

function parsed(path: string): URL | undefined {
  try {
    return new URL(path, THIS_SITE);
  } catch {
    return undefined;
  }
}
