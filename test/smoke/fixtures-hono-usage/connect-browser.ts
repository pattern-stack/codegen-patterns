/**
 * A browser for the connect check (AUTH-2): `fetch` that follows no redirect by itself, and a cookie jar that keeps to the
 * rules a connect depends on. It sends what a browser sends on a top-level GET: no `Origin`, and `Sec-Fetch-Site` for where
 * the address came from. A cookie belongs to one host; `Path`, `Secure` (localhost counts as safe), `__Host-`, `Max-Age=0`
 * and `SameSite` are held.
 */
interface Cookie {
  name: string;
  value: string;
  host: string;
  path: string;
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
}

export interface Visit {
  url: string;
  status: number;
  /** Where the answer sends the browser, made absolute; null when it doesn't. */
  location: string | null;
  /** The `Location` as the server wrote it. */
  sentTo: string | null;
  text: string;
  body: Record<string, unknown>;
}

const safe = (url: URL): boolean => url.protocol === 'https:' || url.hostname === 'localhost' || url.hostname === '127.0.0.1';

export class Browser {
  private jar: Cookie[] = [];

  /** `reach` says which server a public address is, as a name server and a proxy that ends TLS would. */
  constructor(private readonly reach: (url: URL) => string = (url) => url.origin) {}

  /** The same cookies in another browser. */
  copy(): Browser {
    const other = new Browser(this.reach);
    other.jar = this.jar.map((cookie) => ({ ...cookie }));
    return other;
  }

  /** As the app's sign-in would have left it: a session cookie for `origin`, sent back on a top-level GET from elsewhere. */
  signedIn(origin: string, userId: string): this {
    this.keep(new URL(origin), `smoke_session=${userId}; Path=/; HttpOnly; SameSite=Lax`);
    return this;
  }

  cookieNames(host: string): string[] {
    return this.jar.filter((cookie) => cookie.host === host).map((cookie) => cookie.name);
  }

  /** Opens `address`: typed, or followed from the page at `from`. One request. */
  async go(address: string, from?: string): Promise<Visit> {
    const url = new URL(address);
    const site = from === undefined ? 'none' : new URL(from).origin === url.origin ? 'same-origin' : 'cross-site';
    const cookies = this.jar
      .filter((c) => c.host === url.hostname && url.pathname.startsWith(c.path))
      .filter((c) => !c.secure || safe(url))
      .filter((c) => site !== 'cross-site' || c.sameSite !== 'strict')
      .map((c) => `${c.name}=${c.value}`);
    const answered = await fetch(`${this.reach(url)}${url.pathname}${url.search}`, {
      redirect: 'manual',
      headers: {
        host: url.host,
        'sec-fetch-site': site,
        'sec-fetch-mode': 'navigate',
        ...(cookies.length === 0 ? {} : { cookie: cookies.join('; ') }),
      },
    });
    for (const line of answered.headers.getSetCookie()) this.keep(url, line);
    const text = await answered.text();
    const sentTo = answered.headers.get('location');
    let body: Record<string, unknown> = {};
    if (text.startsWith('{')) body = JSON.parse(text) as Record<string, unknown>;
    return { url: url.href, status: answered.status, sentTo, location: sentTo === null ? null : new URL(sentTo, url).href, text, body };
  }

  private keep(url: URL, line: string): void {
    const [pair, ...attributes] = line.split(';').map((part) => part.trim());
    const equals = pair!.indexOf('=');
    const name = pair!.slice(0, equals);
    const attribute = new Map(attributes.map((a) => [a.split('=')[0]!.toLowerCase(), a.split('=').slice(1).join('=')]));
    const cookie: Cookie = {
      name,
      value: pair!.slice(equals + 1),
      host: url.hostname,
      path: attribute.get('path') ?? '/',
      secure: attribute.has('secure'),
      sameSite: (attribute.get('samesite')?.toLowerCase() ?? 'lax') as Cookie['sameSite'],
    };
    if (attribute.has('domain')) throw new Error(`browser: a cookie with a Domain is none this app sets: ${line}`);
    // A browser drops these without a word; the check would rather say so.
    if (cookie.secure && !safe(url)) throw new Error(`browser: a Secure cookie from ${url.origin} is dropped: ${line}`);
    if (name.startsWith('__Host-') && !(cookie.secure && cookie.path === '/')) throw new Error(`browser: this __Host- cookie is dropped: ${line}`);
    this.jar = this.jar.filter((c) => !(c.name === name && c.host === cookie.host && c.path === cookie.path));
    if (attribute.get('max-age') !== '0') this.jar.push(cookie);
  }
}
