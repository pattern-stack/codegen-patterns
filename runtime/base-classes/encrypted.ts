/**
 * What an encrypted column is (USER-1): the ONE statement of it. Its name ends in `_encrypted`, in any spelling
 * (`token_encrypted`, `tokenEncrypted`, `keyAEncrypted`, `TOKEN_ENCRYPTED`), and what it stores can be a ciphertext: `is_encrypted`, a boolean,
 * only says there is one. It does not look for `secret`, `api_key`, `token` or `password`.
 *
 * A leaf: it imports nothing, so the generator reads it too, for what would give such a column out
 * (`src/derived/api/encrypted.ts`) and for an event's payload (`src/schema/encrypted-payload.ts`).
 */

/** What a column stores, by the generator's `ColumnKind`s, and whether that can be a ciphertext. */
const HOLDS_CIPHERTEXT = {
  string: true,
  json: true,
  uuid: true,
  enum: true,
  boolean: false,
  integer: false,
  decimal: false,
  date: false,
  instant: false,
} as const satisfies Readonly<Record<string, boolean>>;

/** The upgrade SQL for stored events (CHANGELOG.md, LAYER-3) has the same pattern; a test holds the two together. */
const NAMED_ENCRYPTED = /([^_-][_-]+([Ee]ncrypted|ENCRYPTED)|[A-Za-z0-9]Encrypted|[a-z0-9]ENCRYPTED)[_-]*$/;

export type StoredKind = keyof typeof HOLDS_CIPHERTEXT;

/** Whether a column of this name, as the database or a row has it, that stores this kind is an encrypted one. */
export function isEncrypted(name: string, kind: StoredKind): boolean {
  return HOLDS_CIPHERTEXT[kind] && NAMED_ENCRYPTED.test(name);
}

/** What every refusal of one says. */
export const ENCRYPTED_RULE = "A column whose name ends in '_encrypted' never leaves the app";
