/**
 * Which requests an app answers, by the address each was sent to and the web page it comes from. Asked before who is asking.
 *
 * A browser sends a page's requests with the sign-in it holds for the app, whoever the page belongs to, and says in `Origin` which
 * page it is. One rule for every way in: a request from a page passes when the page is the app's own, or one the app names
 * (`HTTP_ORIGINS`). A request that comes from no page passes: a server's, a command line's.
 *
 * A page can also have a name of its own that points at the app's machine. To the browser it is then the app's own page, and only
 * the name the request was sent to (`Host`) tells it apart. So an app that listens for this machine alone, or that names its hosts
 * (`HTTP_HOSTS`), answers those names and no other.
 */
import { ForbiddenError } from '../errors';

/** What is asked of a request here. */
export interface AddressedRequest {
  readonly method: string;
  readonly headers: Pick<Headers, 'get' | 'has'>;
  /** The name an HTTP/2 request was sent to (`:authority`), which has no `Host` in its headers. Unset for any other. */
  readonly authority?: string | null;
}

/**
 * The name a request was sent to, or null when it says none. A `Host` that is there holds, whatever else the request says. The request's
 * URL is no place to look: a server fills it with the address it listens on where there is no name, and with whatever the request line says.
 */
const sentTo = ({ headers, authority }: AddressedRequest): string | null => (headers.has('host') ? headers.get('host') : (authority ?? null)) || null;

const listed = (list: string): string[] => list.split(',').map((one) => one.trim()).filter((one) => one !== '');

/**
 * An origin that can be named, as it is compared; null for what names no page. A web page's is a scheme and a host. An app shell's
 * (`capacitor://localhost`, `chrome-extension://<id>`) is taken letter by letter, as its browser sends it: a URL's own `origin` is
 * the word `null` for every such scheme, and would make two of them look equal.
 */
function namedOrigin(origin: string): string | null {
  if (/^https?:/i.test(origin)) return URL.canParse(origin) ? new URL(origin).origin : null;
  return /^(?!(blob|data|file|ftp|wss?):)[a-z][a-z0-9+.-]*:\/\/[^\s/?#@\\,*]+$/.test(origin) ? origin : null;
}

/** Why a value can't be named, where the reason isn't its spelling. */
const NO_ORIGINS: ReadonlyMap<string, string> = new Map([
  ['null', "'null' is what a browser sends for every page without an origin (a file, a sandboxed frame), and any site can make such a page"],
  ['*', "'*' would be every page there is"],
]);

/** What is wrong with a list of origins, or null: each is a scheme and a host, as a browser sends it. */
export function originsProblem(origins: string): string | null {
  const wrong = listed(origins).find((origin) => origin.includes('*') || namedOrigin(origin) !== (/^https?:/i.test(origin) ? origin.toLowerCase() : origin));
  if (wrong === undefined) return null;
  return `expected origins like https://app.example.com or capacitor://localhost, with no path, separated by commas; ${NO_ORIGINS.get(wrong) ?? `'${wrong}' is none`}`;
}

/** The origins a setting names; none when it is unset. Throws on what is none, so the app doesn't start. */
export function allowedOrigins(origins: string | undefined): readonly string[] {
  if (origins === undefined) return [];
  const problem = originsProblem(origins);
  if (problem !== null) throw new Error(`HTTP_ORIGINS: ${problem}.`);
  return listed(origins).map((origin) => namedOrigin(origin)!);
}

/**
 * What is wrong with a list of hosts, or null: each is a name alone. A list that names none is wrong too: it would turn the check
 * off where somebody meant to turn it on.
 */
export function hostsProblem(hosts: string): string | null {
  const names = listed(hosts);
  const wrong = names.length === 0 ? hosts : names.find((name) => !/^([^:*[\]]+|\[[^\]]+\])$/.test(name) || hostnameOf(name) === null);
  return wrong === undefined ? null : `expected names like app.example.com, with no scheme, port or path, separated by commas; '${wrong}' is none`;
}

/** The hosts a setting names; none when it is unset. Throws on what is none, so the app doesn't start. */
export function allowedHosts(hosts: string | undefined): readonly string[] {
  if (hosts === undefined || hosts === '') return [];
  const problem = hostsProblem(hosts);
  if (problem !== null) throw new Error(`HTTP_HOSTS: ${problem}.`);
  return listed(hosts).map((name) => hostnameOf(name)!);
}

/** What is wrong with an address to listen on, or null. Whether this machine has it is only known when the server listens. */
export function listenAddressProblem(address: string): string | null {
  return /^[^\s/[\],:*]+$/.test(address) || /^[^\s/[\],*]*:[^\s/[\],*]*:[^\s/[\],*]*$/.test(address)
    ? null
    : 'expected an address to listen on, with no scheme, port or brackets: 127.0.0.1 for this machine alone, 0.0.0.0 for every IPv4 address';
}

/** The refusal of a request that comes from another site's page, or null. */
export function foreignPage(request: AddressedRequest, allowed: readonly string[]): ForbiddenError | null {
  const { method, headers } = request;
  const origin = headers.get('origin');
  // The browser says whether the page is the app's own, and no page can: its word goes before any `Host`, which a proxy may change
  // or strip of its port, so that another app on the same machine looks like this one. Without its word, `Host` has to do.
  const site = headers.get('sec-fetch-site');
  if (origin === null) {
    // No page is named. What only reads passes all the same: it is what a link from another site sends, and the page that has the
    // link can't read the answer. `none` is somebody's own doing: an address typed in, a bookmark.
    if (site === null || site === 'same-origin' || site === 'none' || method === 'GET' || method === 'HEAD') return null;
    return refused("this request comes from another site's page, and doesn't say which. A page of yours says so in Origin, and passes when HTTP_ORIGINS names it");
  }
  if (site === 'same-origin') return null;
  const page = namedOrigin(origin);
  // `null` above all: a page that has no origin (a sandboxed frame, a file) is no site's, so not this one's, and no setting names it.
  if (page === null) return refused(`this request comes from a page whose origin, ${quoted(origin)}, names no site, so HTTP_ORIGINS can't name it either. Serve the page from an address of its own`);
  if (allowed.includes(page)) return null;
  // Only a web page has an address to compare: an app shell's `localhost` is no address of this app.
  if (site === null && /^https?:/.test(page) && new URL(page).host === hostOf(sentTo(request), new URL(page).protocol)) return null;
  return refused(`this request comes from ${quoted(origin)}, another site's page. If that page is yours, name its origin in HTTP_ORIGINS`);
}
const refused = (message: string) => new ForbiddenError(message, { code: 'foreign_page' });

/**
 * The refusal of a request that was sent to a name that isn't the app's, or null. An address in digits passes: nobody can point one
 * at another machine, so it is no name of somebody else's, and a platform's health check asks by it.
 */
export function foreignHost(request: AddressedRequest, names: readonly string[]): ForbiddenError | null {
  const host = sentTo(request);
  const name = hostnameOf(host);
  if (name !== null && (names.includes(name) || /^(\[.+\]|\d+(\.\d+){3})$/.test(name))) return null;
  const says =
    host === null
      ? "this request doesn't say which name it was sent to. A health check asks by address (http://10.0.3.7:3000), or sends Host with a name in HTTP_HOSTS"
      : name === null
        ? // No setting can hold it, so the refusal doesn't send anybody to one.
          `this request was sent to ${quoted(host)}, which can't be read as a name or an address. Have whatever sends it put one in Host`
        : `this request was sent to ${quoted(name)}, which is no name of this app's. If people reach the app by that name, or a proxy in front of it puts that name in Host, add it to HTTP_HOSTS. Or have the proxy keep the Host it was sent`;
  return new ForbiddenError(says, { code: 'foreign_host' });
}

/** Said at the start of an app that can't tell its own names. Not only what people type: with a proxy that changes `Host`, that alone would refuse everybody. */
const ANSWERS_ANY_NAME =
  'this app listens beyond this machine, and HTTP_HOSTS is empty: it answers whatever name a request was sent to, a name that another ' +
  'site points here included. Set HTTP_HOSTS to the names requests arrive with: what people type (app.example.com), or what a proxy in front puts in Host (api). ' +
  "The app then answers those alone. Behind a proxy that changes Host, an app served over plain http, or to browsers that don't say whether a page is the app's own " +
  '(Safari before 16.4), needs its own page in HTTP_ORIGINS too (http://app.example.com), or what that page sends is refused.';

/** Is it this machine alone that reaches an app listening there? */
function thisMachineAlone(listenOn: string): boolean {
  const name = hostnameOf(listenOn.includes(':') ? `[${listenOn}]` : listenOn);
  // The last is IPv4's 127.0.0.0/8 written as IPv6.
  return name !== null && /^(localhost|127(\.\d+){3}|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\])$/.test(name);
}

export interface AddressCheckOptions {
  /** `HTTP_ORIGINS` and `HTTP_HOSTS`, as they are loaded. */
  readonly settings: { readonly origins: string | undefined; readonly hosts: string | undefined };
  /** The address the server listens on. */
  readonly listenOn: string;
  readonly warn: (message: string) => void;
}

/** The check in front of an app: the refusal of a request it doesn't answer, or null. Says at once what it can't check, and throws when it isn't told where the app listens. */
export function addressCheck({ settings, listenOn, warn }: AddressCheckOptions): (request: AddressedRequest) => ForbiddenError | null {
  const pages = allowedOrigins(settings.origins);
  const hosts = allowedHosts(settings.hosts);
  // The type asks for it, but TypeScript may never have looked. Taken for an app that listens further, it would answer every name.
  if (typeof listenOn !== 'string' || listenAddressProblem(listenOn) !== null) {
    throw new Error(
      "createApp needs the address its server listens on, to know which names it answers. In main.ts, with `const { listenOn, port } = app.system('settings').http;`, " +
        'write `serve({ fetch: createApp(app, { listenOn }).fetch, hostname: listenOn, port: Number(port) })`. If it passes a `requester`, keep that beside `listenOn`.',
    );
  }
  const names = thisMachineAlone(listenOn) || hosts.length > 0 ? ['localhost', ...hosts] : null;
  if (names === null) warn(ANSWERS_ANY_NAME);
  const told = new Set<string>();
  return (request) => {
    const refusal = (names === null ? null : foreignHost(request, names)) ?? foreignPage(request, pages);
    if (refusal === null) return null;
    // Logged too, the first of each kind: whoever runs the app may never see the 403, and a browser may show its page only a CORS error.
    // A kind is what was refused, and whether the request said what the check goes by: its name, or the browser's word on the page.
    // A name or a page that can't be read is one of its own: no setting lets it pass, so it mustn't keep quiet about one that would.
    const said = refusal.code === 'foreign_host' ? sentTo(request) !== null : request.headers.has('sec-fetch-site');
    const kind = `${refusal.code} ${unreadable(refusal, request) ? 'unreadable' : said}`;
    if (!told.has(kind)) {
      told.add(kind);
      const unsaid = refusal.code === 'foreign_page' && !said ? `. ${BROWSER_SILENT}, and the request was sent to ${quoted(sentTo(request) ?? '')}` : '';
      warn(`refused a request (403): ${refusal.message}${unsaid}. The next one like it isn't logged.`);
    }
    return refusal;
  };
}

/** Did the refused request give a name or a page that is none? */
function unreadable({ code }: ForbiddenError, request: AddressedRequest): boolean {
  if (code === 'foreign_host') return sentTo(request) !== null && hostnameOf(sentTo(request)) === null;
  const origin = request.headers.get('origin');
  return origin !== null && namedOrigin(origin) === null;
}

/** It may well be the app's own page, so the log says what the check had to go by. */
const BROWSER_SILENT = "Its browser didn't say whether that page is the app's own (over plain http none does, but to localhost; Safari before 16.4 never does)";

/** What a request said, as a message repeats it: no longer than a name can be, and nothing a log or a terminal takes for its own. */
const quoted = (sent: string): string => `'${(sent.length > 253 ? `${sent.slice(0, 253)}…` : sent).replace(/\p{Cc}/gu, '?')}'`;

/** A host as an address holds it, parsed. Null for none, and for one that is no host. */
function parsedHost(host: string | null, protocol: string): URL | null {
  if (host === null || !/^[^/?#@\\\s]+$/.test(host)) return null;
  const address = `${protocol}//${host}`;
  return URL.canParse(address) ? new URL(address) : null;
}

/** The `Host` a request was sent to, without the port that goes without saying. */
const hostOf = (host: string | null, protocol: string): string | null => parsedHost(host, protocol)?.host ?? null;

/** The name in a `Host`: no port, no capitals, and no dot at its end. */
const hostnameOf = (host: string | null): string | null => parsedHost(host, 'http:')?.hostname.replace(/\.$/, '') || null;
