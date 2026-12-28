import { FileStoreError } from '../errors.ts';

/** The type the sender names isn't one the app takes, or is none at all. */
export class TypeNotAllowedError extends FileStoreError {
  readonly code = 'type_not_allowed';
}

/** The sender went away, or sent another number of bytes than it said. Nothing was kept. */
export class SenderGoneError extends FileStoreError {
  readonly code = 'sender_gone';
}

/** The sender is there and sends nothing. Nothing was kept. */
export class SenderStalledError extends FileStoreError {
  readonly code = 'sender_stalled';
}

/**
 * What the other side is told of each error, by its `code`. Never the error's own message: that may name the key.
 *
 * A bad key or option is a mistake of the app, which chose them, and not of who asks.
 */
const ANSWERS: Record<string, { status: number; says: string }> = {
  file_not_found: { status: 404, says: 'There is no such file.' },
  file_exists: { status: 409, says: 'There is such a file already.' },
  range_not_satisfiable: { status: 416, says: 'The file ends before that.' },
  file_too_large: { status: 413, says: 'The file is too large.' },
  type_not_allowed: { status: 415, says: 'Files of this type are not taken.' },
  sender_gone: { status: 400, says: 'The file did not arrive whole.' },
  sender_stalled: { status: 408, says: 'The file took too long to arrive.' },
  store_unavailable: { status: 503, says: 'Files are out of reach at the moment.' },
  bad_key: { status: 500, says: 'Something went wrong.' },
  bad_option: { status: 500, says: 'Something went wrong.' },
  bad_settings: { status: 500, says: 'Something went wrong.' },
};

/** The answer for an error of this package: a status and one plain sentence. Any other error is thrown on, for the app. */
export function errorResponse(error: unknown): Response {
  const answer = error instanceof FileStoreError ? ANSWERS[error.code] : undefined;
  if (!answer) throw error;
  return new Response(`${answer.says}\n`, {
    status: answer.status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}
