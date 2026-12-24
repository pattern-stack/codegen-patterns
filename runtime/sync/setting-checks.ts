/**
 * The rules the feeds' settings are held to (SYNC-2). A leaf that loads no library, so the settings check and what
 * uses each value read the same one. No answer quotes the value: either can hold a secret.
 */

/**
 * What is wrong with the address of a server this app asks with `fetch`, or null. One with a user or a password in it is
 * refused: `fetch` on Node won't take it, and says so in an error that quotes the whole address.
 */
export function serverAddressProblem(address: string): string | null {
  if (!URL.canParse(address)) return 'expected an address, like http://localhost:3000';
  const { protocol, username, password } = new URL(address);
  if (protocol !== 'http:' && protocol !== 'https:') return 'expected an address that starts with http:// or https://';
  return username === '' && password === '' ? null : 'expected an address with no user or password in it';
}

/**
 * What is wrong with how this app says Electric's secret, or null. An Electric with none answers whoever reaches it, any web
 * page open in a browser on its machine included, so an app never goes without by oversight. Electric has this same rule, over
 * the same two names, and refuses to start with neither or with both. A blank one is none here; Electric starts with it.
 */
export function electricSecretProblem({ electricSecret, electricInsecure }: { readonly electricSecret?: string | undefined; readonly electricInsecure?: string | undefined }): string | null {
  const secret = (electricSecret ?? '').trim() !== '';
  const insecure = electricInsecure === 'true';
  if (!secret && !insecure) {
    return 'not set, and an Electric with no secret answers any web page open in a browser on its machine. Give this app and Electric the same one, or say ELECTRIC_INSECURE=true to both on a machine nobody else reaches';
  }
  return secret && insecure ? 'set beside ELECTRIC_INSECURE=true, which says that there is none: take one of them out' : null;
}
