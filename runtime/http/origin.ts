/**
 * Which web pages may read what the app answers. A browser sends a page's requests with the sign-in it holds for the app, whoever
 * the page belongs to, and says in `Origin` which page it is.
 *
 * One rule for every way in: a request from a page passes when the page is the app's own, or one the app names (`HTTP_ORIGINS`). A
 * request that names no page passes: a server's, a command line's, and a page's own plain `GET`, which a browser doesn't mark.
 */
import { ForbiddenError } from '../errors';

const listed = (origins: string): string[] => origins.split(',').map((origin) => origin.trim()).filter((origin) => origin !== '');

/** What is wrong with a list of origins, or null: each is a scheme and a host, as a browser sends it. `*` would be every page there is. */
export function originsProblem(origins: string): string | null {
  const wrong = listed(origins).find((origin) => !/^https?:\/\//i.test(origin) || !URL.canParse(origin) || new URL(origin).origin !== origin.toLowerCase());
  return wrong === undefined ? null : `expected origins like https://app.example.com, with no path, separated by commas; '${wrong}' is none`;
}

/** The origins a setting names; none when it is unset. Throws on what is none, so the app doesn't start. */
export function allowedOrigins(origins: string | undefined): readonly string[] {
  if (origins === undefined) return [];
  const problem = originsProblem(origins);
  if (problem !== null) throw new Error(`HTTP_ORIGINS: ${problem}.`);
  return listed(origins).map((origin) => new URL(origin).origin);
}

/** The refusal of a request that comes from another site's page, or null. */
export function foreignPage(headers: Pick<Headers, 'get'>, allowed: readonly string[]): ForbiddenError | null {
  const origin = headers.get('origin');
  if (origin === null) return null;
  // The browser says whether the page is the app's own, and no page can: its word goes before any `Host`, which a proxy may change
  // or strip of its port, so that another app on the same machine looks like this one. Without its word, `Host` has to do.
  const site = headers.get('sec-fetch-site');
  if (site === 'same-origin') return null;
  // `null` is a page that has no origin (a sandboxed frame, a file): no site's, so not this one's.
  if (URL.canParse(origin)) {
    const page = new URL(origin);
    if (allowed.includes(page.origin)) return null;
    if (site === null && page.host === hostOf(headers.get('host'), page.protocol)) return null;
  }
  return new ForbiddenError("this request comes from another site's page. If that page is yours, name its origin in HTTP_ORIGINS", { code: 'foreign_page' });
}

/** The `Host` a request was sent to, without the port that goes without saying. Null for none, and for one that is no host. */
function hostOf(host: string | null, protocol: string): string | null {
  if (host === null || !/^[^/?#@\\\s]+$/.test(host)) return null;
  const address = `${protocol}//${host}`;
  return URL.canParse(address) ? new URL(address).host : null;
}
