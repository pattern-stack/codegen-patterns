/**
 * Every error a store throws of itself. `code` is for programs and doesn't change; the message is for people.
 *
 * A message may name the key. It never holds a secret of the store or where its folder is, and neither does any other
 * property: these errors are logged whole. That is why a `StoreUnavailableError` has no `cause`.
 */
export abstract class FileStoreError extends Error {
  abstract readonly code: string;
  override get name(): string {
    return this.constructor.name;
  }
}

export class FileNotFoundError extends FileStoreError {
  readonly code = 'file_not_found';
  readonly key: string;
  constructor(key: string) {
    super(`There is no file '${key}'.`);
    this.key = key;
  }
}

export class FileExistsError extends FileStoreError {
  readonly code = 'file_exists';
  readonly key: string;
  constructor(key: string) {
    super(`There is a file '${key}' already.`);
    this.key = key;
  }
}

export class BadKeyError extends FileStoreError {
  readonly code = 'bad_key';
}

/** An option, or a body, that no store takes. */
export class BadOptionError extends FileStoreError {
  readonly code = 'bad_option';
}

/** The file is longer than this store can keep. `limit` is the most it takes, in bytes. */
export class FileTooLargeError extends FileStoreError {
  readonly code = 'file_too_large';
  readonly key: string;
  readonly limit: number;
  constructor(key: string, limit: number) {
    super(`'${key}' is larger than the ${limit} bytes this store takes.`);
    this.key = key;
    this.limit = limit;
  }
}

/** The range begins at or after the file's end. `size` is what an HTTP answer (416) names. */
export class RangeNotSatisfiableError extends FileStoreError {
  readonly code = 'range_not_satisfiable';
  readonly key: string;
  readonly size: number;
  constructor(key: string, size: number) {
    super(`The range begins after the end of '${key}', which has ${size} bytes.`);
    this.key = key;
    this.size = size;
  }
}

/** The store can't be reached, or can't do its work: a full disk, no right to write, a file that was damaged. */
export class StoreUnavailableError extends FileStoreError {
  readonly code = 'store_unavailable';
  /** The system's own short name for it (`ENOSPC`), or a few words. Never a path, an address or a secret. */
  readonly reason: string;
  constructor(reason: string) {
    super(`The file store failed: ${reason}.`);
    this.reason = reason;
  }
}

/** The settings name no store, or miss something it needs. */
export class BadSettingsError extends FileStoreError {
  readonly code = 'bad_settings';
}

/** The report file of a copy can't be read or written, or it is another file. */
export class ReportFileError extends FileStoreError {
  readonly code = 'report_file';
  /** The system's short name for it (`ENOENT`), or a few words. Never where the file is. */
  readonly reason: string;
  constructor(reason: string) {
    super(`The report file can't be used: ${reason}.`);
    this.reason = reason;
  }
}

/**
 * What to throw for what an adapter threw. A system's error carries a `code` and, in its message, often a path or an
 * address: only the code goes on. An error without one is a mistake in the code and is thrown as it is.
 */
export function asStoreError(error: unknown): unknown {
  if (error instanceof FileStoreError || error instanceof TypeError || !(error instanceof Error)) return error;
  const { code } = error as Error & { code?: unknown };
  return typeof code === 'string' ? new StoreUnavailableError(code) : error;
}
