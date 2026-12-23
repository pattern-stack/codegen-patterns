/**
 * The rules two of the feeds' settings are held to (SYNC-2). A leaf that loads no library, so the settings check and what
 * uses each value read the same one. No answer quotes the value: either can hold a secret.
 */

/** HS256's own size: a shorter secret is easier to guess than the signature it makes. */
const MIN_BYTES = 32;

/** What is wrong with a secret that signs, or null. */
export function signingSecretProblem(secret: string): string | null {
  const bytes = new TextEncoder().encode(secret).length;
  return bytes >= MIN_BYTES ? null : `expected at least ${MIN_BYTES} bytes, got ${bytes} (\`openssl rand -base64 32\` makes one)`;
}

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
