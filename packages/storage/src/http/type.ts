/**
 * What becomes of a file that is a page and can carry a script (HTML, XHTML, SVG):
 * - `download`: it is saved, not shown.
 * - `sandboxed`: it is shown and its scripts run, shut into an origin of its own by the browser, and it loads nothing from
 *   anywhere but the hosts the app names (`pagesMayLoadFrom`).
 * - `with-the-rights-of-this-address`: it is shown like a page of the app. Whoever wrote the file can then do what the
 *   reader can do at this address, so only for an address that has nothing else on it: no app, no cookies, no API.
 */
export type PageMode = 'download' | 'sandboxed' | 'with-the-rights-of-this-address';

/**
 * What a page may do in its sandbox. Without `allow-same-origin` it has an origin that nothing else has, so the app's
 * cookies, storage and answers are a stranger's to it. Without `allow-top-navigation` it can't replace the page around it.
 *
 * That alone stops reading, not writing: WebKit sends the reader's cookies along with what a shut-in page in a frame asks of
 * the app, `SameSite=Strict` ones too. So it may load nothing, and nothing goes out by `fetch`, a beacon, a socket, a picture
 * or a frame. `allow-forms` only lets a page's own script handle its forms: `form-action 'none'` keeps them from being sent.
 *
 * WebKit doesn't hand this policy on to all that a page can start: a shared worker or an audio worklet made of a `data:`
 * address asks what it likes of anybody, with the reader's cookies. So scripts and workers may not come from `data:`.
 *
 * What no policy stops, seen in Chrome and WebKit: opening an address, or going there; and WebRTC, which takes what the page
 * holds to any host, though never the reader's cookies (`webrtc 'block'` does nothing in either). In WebKit also an audio
 * worklet from a host in `loadFrom`: its script can ask for any address, the app's too, with the cookies, by GET.
 */
const sandbox = (loadFrom: readonly string[]) =>
  [
    'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox',
    ["default-src 'unsafe-inline' 'unsafe-eval' data: blob:", ...loadFrom].join(' '),
    ["script-src 'unsafe-inline' 'unsafe-eval' blob:", ...loadFrom].join(' '),
    'worker-src blob:',
    "form-action 'none'",
  ].join('; ');

/** A whole origin and nothing else: these go into the policy as they are, where a `;` or a `*` would open it. */
export const isOrigin = (value: string): boolean =>
  /^(?:https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d{1,5})?$/i.test(value);

interface Shown {
  inline: boolean;
  policy?: string;
}

const SAVED: Shown = { inline: false, policy: 'sandbox' };

const PAGE_MODES: Record<PageMode, (loadFrom: readonly string[]) => Shown> = {
  download: () => SAVED,
  sandboxed: (loadFrom) => ({ inline: true, policy: sandbox(loadFrom) }),
  'with-the-rights-of-this-address': () => ({ inline: true }),
};

const PAGES: ReadonlySet<string> = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);

/** Shown as they are: none of them can carry a script that runs with the rights of the address. */
const HARMLESS =
  /^(?:image\/(?:png|apng|jpeg|gif|webp|avif|bmp|heic|heif|x-icon|vnd\.microsoft\.icon)|(?:audio|video)\/[a-z0-9.-]+|text\/plain|application\/pdf)$/;

/** Another file on this address could load it as its script, whatever `content-disposition` says. */
const SCRIPT = /(?:java|ecma|live|j)script/;

/** How a file of this type goes out: its `content-type`, and whether the browser shows it, and under which policy. */
export function shownAs(contentType: string, pages: PageMode, loadFrom: readonly string[]): Shown & { contentType: string } {
  const essence = essenceOf(contentType);
  // Put together anew: a browser takes `image/png;x,text/html` for a list, and believes its last.
  const charset = /; ?charset="?([A-Za-z0-9_.:-]+)"?(?=$|;| )/i.exec(contentType)?.[1];
  const plain = charset ? `${essence}; charset=${charset}` : essence;
  if (PAGES.has(essence)) return { contentType: plain, ...PAGE_MODES[pages](loadFrom) };
  if (HARMLESS.test(essence)) return { contentType: plain, inline: true };
  return { contentType: SCRIPT.test(essence) ? 'application/octet-stream' : plain, ...SAVED };
}

/** `Text/HTML; charset=utf-8` is `text/html`. */
export const essenceOf = (contentType: string): string => (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
