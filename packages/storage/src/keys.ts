import { BadKeyError } from './errors.ts';

declare const checked: unique symbol;
/** A key that `checkKey` let through. An adapter takes only these, so one that skips the check doesn't compile. */
export type FileKey = string & { readonly [checked]: 'key' };
/** A beginning of keys that `checkPrefix` let through; may be empty. */
export type KeyPrefix = string & { readonly [checked]: 'prefix' };

/**
 * The longest key, in characters (each is one byte). S3 would take 1024. A file system decides: macOS takes 1023 bytes for
 * a whole path, and the local folder may need two for one of a key's. Raising it later breaks nobody; lowering it would.
 */
export const MAX_KEY_LENGTH = 400;
/** The longest part between two slashes. A file's name may have 255 bytes, and the local folder adds up to 52. */
export const MAX_SEGMENT_LENGTH = 200;

/** The one rule for keys: plain characters, parts divided by single slashes, none of them `.` or `..`. */
export function checkKey(key: string): FileKey {
  const wrong = wrongWith(key, 'key');
  if (wrong) throw new BadKeyError(`${shown(key)} is no key for a file: ${wrong}.`);
  return key as FileKey;
}

/** The same rule, for names a store holds that need not be ours. */
export function isKey(name: string): name is FileKey {
  return wrongWith(name, 'key') === null;
}

/** The rule for `prefix` and `after`: the beginning of some key, cut anywhere. */
export function checkPrefix(option: 'prefix' | 'after', value: string): KeyPrefix {
  const wrong = value === '' ? null : wrongWith(value, 'beginning');
  if (wrong) throw new BadKeyError(`${shown(value)} is no '${option}' for a list: ${wrong}.`);
  return value as KeyPrefix;
}

function wrongWith(value: unknown, what: 'key' | 'beginning'): string | null {
  if (typeof value !== 'string') return 'it is not a text';
  if (value === '') return 'it is empty';
  if (value.length > MAX_KEY_LENGTH) return `it is longer than ${MAX_KEY_LENGTH} characters`;
  if (!/^[A-Za-z0-9._/-]*$/.test(value)) return 'only A-Z a-z 0-9 . _ - and / may be in it';
  const segments = value.split('/');
  if (segments.some((segment) => segment.length > MAX_SEGMENT_LENGTH)) {
    return `a part of it is longer than ${MAX_SEGMENT_LENGTH} characters`;
  }
  // The last part of a beginning may go on: `a/` as `a/b`, `a/..` as `a/..b`.
  const whole = what === 'key' ? segments : segments.slice(0, -1);
  if (whole.includes('')) return 'a slash stands at its start or end, or beside another';
  if (whole.some((segment) => segment === '.' || segment === '..')) return "a part of it is '.' or '..'";
  return null;
}

/** A refused key as a message may show it: escaped, and cut, because it can be anything a caller sent. */
function shown(value: unknown): string {
  if (typeof value !== 'string') return `A ${typeof value}`;
  return JSON.stringify(value.length > 100 ? `${value.slice(0, 100)}…` : value);
}
