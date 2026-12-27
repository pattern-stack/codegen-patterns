/**
 * Every error the runtime knows, and what each is answered with (ACCESS-2a). Framework-free, and the one list: a command's
 * refusal (`refusalOf`, `commands.ts`) and Nest's filter (`nest-error-filter.ts`) both read it, so the two targets answer
 * the same error with the same status and body. Each body is built by the error's own owner.
 */
import { CrossTenantDeleteError, MissingTenantIdError, tryGetRequester } from './base-classes/tenant-context';
import { constraintViolationBody, constraintViolationOf, type ConstraintViolationCode } from './db-constraint-errors';
import { AppError, BadRequestError, ConflictError, errorBody, type AppErrorStatus, type ErrorBodyStatus } from './errors';
import { IncludeNotAllowedError } from './http/includes';
import { createLogger } from './logger';
import { workspaceRequired } from './requester';
import { MissingTenantIdError as MissingEventTenantError } from './subsystems/events/events-errors';

const logger = createLogger('known-errors');

/** Which known error it is: an application error by its status, the others by their wire code. */
export type KnownErrorKey = IncludeNotAllowedError['code'] | ConstraintViolationCode | AppErrorStatus;

export interface KnownErrorAnswer {
  readonly key: KnownErrorKey;
  readonly status: ErrorBodyStatus;
  /** The response body, ready to send. */
  readonly body: object;
  readonly message: string;
  /** What happened, for a way in that answers in words: `message`, but naming no table and no constraint. */
  readonly detail: string;
}

const appErrorAnswer = (err: AppError, key: KnownErrorKey = err.status): KnownErrorAnswer => ({
  key,
  status: err.status,
  body: errorBody(err),
  message: err.message,
  detail: err.message,
});

/**
 * Is a missing tenant the caller's to fix: they are known, they named no workspace, and what they asked for is in one?
 * With no requester at all, with one that has a workspace, or thrown inside `withAllTenants(…)` (a write that names no
 * owner), the same error is a mistake in the app: a crash.
 */
function namedNoWorkspace(err: MissingTenantIdError | MissingEventTenantError): boolean {
  const requester = tryGetRequester();
  return requester !== undefined && requester.tenantId === undefined && err.tenantScope !== 'all';
}

/**
 * What was logged of a missing tenant: a request that names no workspace is ordinary, so once for each repository and
 * each event type, which the message names.
 */
const warned = new Set<string>();

/**
 * From here, a caller who named no workspace and an app whose way in never sets a tenant look the same, and only the
 * first can fix it. So the caller is told to name one, and the log says what the app may have forgotten.
 */
function warnOfMissingTenant(err: MissingTenantIdError | MissingEventTenantError): void {
  if (warned.has(err.message)) return;
  warned.add(err.message);
  logger.warn(err.message);
}

/**
 * What `err` is answered with, or null when it is a crash. Call it inside the request's requester (a Nest filter and
 * `attempt` both are): whether a missing tenant is the caller's mistake depends on it.
 */
export function knownErrorAnswer(err: unknown): KnownErrorAnswer | null {
  if (err instanceof IncludeNotAllowedError) {
    // The body a generated Nest controller builds for it: `{ statusCode, error, code, path, message }`.
    return appErrorAnswer(new BadRequestError(err.message, { code: err.code, details: { path: err.path } }), err.code);
  }
  // The repositories' and the event bus's: a row of no workspace can still have an event that must be in one.
  if ((err instanceof MissingTenantIdError || err instanceof MissingEventTenantError) && namedNoWorkspace(err)) {
    warnOfMissingTenant(err);
    return appErrorAnswer(workspaceRequired());
  }
  if (err instanceof CrossTenantDeleteError) {
    // The caller can't see the rows that stop it, so it is told that they exist and nothing about whose. The app's own way
    // out is in the log.
    logger.warn(err.message);
    return appErrorAnswer(
      new ConflictError("Rows outside your reach still hang on this one, so it can't be deleted.", { code: 'rows_out_of_reach' }),
    );
  }
  if (err instanceof AppError) return appErrorAnswer(err);
  const violation = constraintViolationOf(err);
  if (violation) {
    return { key: violation.code, status: violation.status, body: constraintViolationBody(violation), message: violation.message, detail: violation.detail };
  }
  return null;
}
