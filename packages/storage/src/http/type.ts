/**
 * What becomes of a file that is a page and can carry a script (HTML, XHTML, SVG):
 * - `download`: it is saved, not shown.
 * - `sandboxed`: it is shown and its scripts run, shut into an origin of its own by the browser.
 * - `with-the-rights-of-this-address`: it is shown like a page of the app. Whoever wrote the file can then do what the
 *   reader can do at this address, so only for an address that has nothing else on it: no app, no cookies, no API.
 */
export type PageMode = 'download' | 'sandboxed' | 'with-the-rights-of-this-address';

/**
 * What a page may do in its sandbox. Without `allow-same-origin` it has an origin that nothing else has, so the app's
 * cookies, storage and answers are a stranger's to it. Without `allow-top-navigation` it can't replace the page around it.
 *
 * `allow-forms` only lets a page's own script handle its forms: `form-action 'none'` keeps the browser from sending one,
 * which some would do with the reader's cookies.
 */
const SANDBOX = [
  'sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox',
  "form-action 'none'",
].join('; ');

interface Shown {
  inline: boolean;
  policy?: string;
}

const PAGE_MODES: Record<PageMode, Shown> = {
  download: { inline: false, policy: 'sandbox' },
  sandboxed: { inline: true, policy: SANDBOX },
  'with-the-rights-of-this-address': { inline: true },
};

const PAGES: ReadonlySet<string> = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);

/** Shown as they are: none of them can carry a script that runs with the rights of the address. */
const HARMLESS =
  /^(?:image\/(?:png|apng|jpeg|gif|webp|avif|bmp|heic|heif|x-icon|vnd\.microsoft\.icon)|(?:audio|video)\/[a-z0-9.-]+|text\/plain|application\/pdf)$/;

/** Another file on this address could load it as its script, whatever `content-disposition` says. */
const SCRIPT = /(?:java|ecma|live|j)script/;

/** How a file of this type goes out: its `content-type`, and whether the browser shows it, and under which policy. */
export function shownAs(contentType: string, pages: PageMode): Shown & { contentType: string } {
  const essence = essenceOf(contentType);
  // Put together anew: a browser takes `image/png;x,text/html` for a list, and believes its last.
  const charset = /; ?charset="?([A-Za-z0-9_.:-]+)"?(?=$|;| )/i.exec(contentType)?.[1];
  const plain = charset ? `${essence}; charset=${charset}` : essence;
  if (PAGES.has(essence)) return { contentType: plain, ...PAGE_MODES[pages] };
  if (HARMLESS.test(essence)) return { contentType: plain, inline: true };
  return { contentType: SCRIPT.test(essence) ? 'application/octet-stream' : plain, ...PAGE_MODES.download };
}

/** `Text/HTML; charset=utf-8` is `text/html`. */
export const essenceOf = (contentType: string): string => (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
