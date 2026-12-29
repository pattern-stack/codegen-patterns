/**
 * Plain application errors (PW-0). Framework-free: nothing here imports Nest.
 *
 * Generated services throw these on both targets, and the HTTP layer, whichever it is, maps them to a response: a
 * Hono route through the command's refusal, Nest through `KnownErrorsModule`'s filter (`nest-error-filter.ts`), both by
 * `known-errors.ts`. A generated Nest controller still throws Nest's own `BadRequestException` for a bad `?include=`.
 *
 * Each error carries its status and renders the body Nest's exception of the same
 * status would send, key for key and in Nest's key order (`{ message, error,
 * statusCode }` for a bare message; `{ statusCode, error, code, ...details,
 * message }` with a code, as the generated code builds it), so a non-Nest HTTP layer that sends `errorBody(err)` answers
 * exactly as the Nest twin does (the REST parity gate, H-1).
 */

/** The set-up guide, as a link: the package ships no `docs/`, so an app has no file to open. */
export const CONSUMER_SETUP_URL = 'https://github.com/pattern-stack/codegen-patterns/blob/main/docs/CONSUMER-SETUP.md';

/**
 * The HTTP reason phrase for each status a generated error body carries, as Nest prints it: the application
 * errors here (400, 401, 403, 404, 409), the constraint violations in `db-constraint-errors.ts` (409, 422), and what the
 * feed gateway answers for itself (`sync/gateway.ts`).
 */
export const HTTP_REASONS = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
} as const;

export type ErrorBodyStatus = keyof typeof HTTP_REASONS;

/** The statuses an application error can carry. */
export type AppErrorStatus = Extract<ErrorBodyStatus, 400 | 401 | 403 | 404 | 409>;

/** The keys `errorBody` owns; a detail can't shadow them. */
const RESERVED_BODY_KEYS = ['statusCode', 'error', 'code', 'message'] as const;

/** Extra fields in the response body, between `code` and `message` (e.g. the `path` of a refused include). */
export type AppErrorDetails = Readonly<Record<string, string | number | boolean | null | readonly string[]>>;

/**
 * An error about who is asking says so: it would be the same on every attempt and for every item, so nothing is gained by
 * trying again or by going on to the next one. A job's step fails at once, and an integration run stops where it is. The
 * jobs engine (`@pattern-stack/jobs`) reads the same property on its own side: neither package needs a name from the other.
 *
 * Every `ForbiddenError` says it, so don't turn a provider's rate limit into one.
 */
export interface NonRetryable {
  readonly nonRetryable: true;
}

/** Whether an error says of itself that it is not worth another try. Only `true` counts. */
export function saysNonRetryable(err: unknown): err is NonRetryable {
  return typeof err === 'object' && err !== null && (err as { nonRetryable?: unknown }).nonRetryable === true;
}

export interface AppErrorOptions {
  /** A stable wire code, e.g. `sort_not_combinable`. Omitted from the body when absent. */
  readonly code?: string;
  readonly details?: AppErrorDetails;
  readonly cause?: unknown;
}

/** An error the caller caused, with the status an HTTP layer answers it with. */
export abstract class AppError extends Error {
  abstract readonly status: AppErrorStatus;
  readonly code: string | undefined;
  readonly details: AppErrorDetails | undefined;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    for (const key of RESERVED_BODY_KEYS) {
      if (options.details && key in options.details) {
        throw new TypeError(`${new.target.name}: '${key}' is part of every error body and can't be a detail`);
      }
    }
    this.code = options.code;
    this.details = options.details;
  }
}

/** The thing asked for doesn't exist (or isn't visible to the requester). */
export class NotFoundError extends AppError {
  override readonly name = 'NotFoundError';
  readonly status = 404 as const;
}

/** The request is malformed or names something it can't combine. */
export class BadRequestError extends AppError {
  override readonly name = 'BadRequestError';
  readonly status = 400 as const;
}

/** Nobody is signed in, or the credential isn't valid (ID-1: the requester port's `unauthenticated`). */
export class UnauthorizedError extends AppError implements NonRetryable {
  override readonly name = 'UnauthorizedError';
  readonly status = 401 as const;
  readonly nonRetryable = true as const;
}

/** The requester is known, and may not do this (not a member of the workspace, or a role that can't). */
export class ForbiddenError extends AppError implements NonRetryable {
  override readonly name = 'ForbiddenError';
  readonly status = 403 as const;
  readonly nonRetryable = true as const;
}

/** The request conflicts with the current state (already a member; the last owner can't leave). */
export class ConflictError extends AppError {
  override readonly name = 'ConflictError';
  readonly status = 409 as const;
}

/** The HTTP status an error names itself: an application error's, or a Nest `HttpException`'s. Undefined: it names none. */
export function statusOf(err: unknown): number | undefined {
  const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
  return typeof status === 'number' ? status : undefined;
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

/** The response body for an application error: the body Nest's exception of the same status sends. */
export interface AppErrorBody {
  readonly statusCode: AppErrorStatus;
  readonly error: string;
  readonly code?: string;
  readonly message: string;
  readonly [detail: string]: string | number | boolean | null | undefined | readonly string[];
}

/**
 * The body every generated error with a code sends, in Nest's key order: `{ statusCode, error, code, ...details,
 * message }`. `errorBody` and `constraintViolationBody` (`db-constraint-errors.ts`) both build theirs here.
 */
export function codedErrorBody<S extends ErrorBodyStatus, D extends AppErrorDetails>(
  status: S,
  code: string | undefined,
  details: D | undefined,
  message: string,
): { readonly statusCode: S; readonly error: (typeof HTTP_REASONS)[S]; readonly code?: string; readonly message: string } & D {
  return {
    statusCode: status,
    error: HTTP_REASONS[status],
    ...(code === undefined ? {} : { code }),
    ...details,
    message,
  } as { readonly statusCode: S; readonly error: (typeof HTTP_REASONS)[S]; readonly code?: string; readonly message: string } & D;
}

export function errorBody(err: AppError): AppErrorBody {
  // Nest builds a message-only exception's body as `{ message, error, statusCode }`; the generated code passes
  // an object (`{ statusCode, error, code, …, message }`) whenever it has a code, and Nest sends that as given.
  if (err.code === undefined && err.details === undefined) {
    return { message: err.message, error: HTTP_REASONS[err.status], statusCode: err.status };
  }
  return codedErrorBody(err.status, err.code, err.details, err.message);
}
