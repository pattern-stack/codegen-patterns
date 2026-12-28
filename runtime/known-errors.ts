/**
 * Every error the runtime knows, and what each is answered with (ACCESS-2a). Framework-free, and the one list: a command's
 * refusal (`refusalOf`, `commands.ts`) and Nest's filter (`nest-error-filter.ts`) both read it, so the two targets answer
 * the same error with the same status and body. Each body is built by the error's own owner.
 */
import { OutOfScopeWriteError } from './base-classes/inheritance';
import {
  CrossTenantDeleteError,
  CrossUserWriteError,
  MissingTenantIdError,
  MissingUserIdError,
  TenantRequiredError,
  type Caller,
} from './base-classes/tenant-context';
import { crashLine } from './database-steps';
import { constraintViolationBody, constraintViolationOf, driverErrorOf, type ConstraintViolationCode } from './db-constraint-errors';
import { placeOf } from './each-at';
import { AppError, BadRequestError, ConflictError, errorBody, ForbiddenError, type AppErrorStatus, type ErrorBodyStatus } from './errors';
import { givenUpCauseOf, triesOf } from './given-up';
import { IncludeNotAllowedError } from './http/includes';
import { createLogger } from './logger';
import { nobodySignedIn, personRequired, workspaceRequired } from './requester';
import { MissingTenantIdError as MissingEventTenantError } from './subsystems/events/events-errors';
import { InvalidInputError, validationErrorBody } from './validation-error';

const logger = createLogger('known-errors');

/** Which known error it is: an application error by its status, the others by their wire code. */
export type KnownErrorKey = 'invalid_input' | 'try_again' | IncludeNotAllowedError['code'] | ConstraintViolationCode | AppErrorStatus;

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
 * What a caller is told to bring when the rows depend on who is asking and they didn't say: a workspace, or a person
 * (ACCESS-2b-2). The error says who the caller was where it was thrown; with none, the mistake is the app's: a crash.
 */
const NO_TENANT_GIVEN: Readonly<Record<Caller, () => AppError>> = { nobody: nobodySignedIn, role: workspaceRequired, person: workspaceRequired };
const NO_USER_GIVEN: Readonly<Record<Caller, (() => AppError) | null>> = {
  nobody: nobodySignedIn,
  role: personRequired,
  // They are signed in, under an id that is no person's (`personOf`).
  person: null,
};

/**
 * What was logged of a request whose sign-in may be the cause: such a request is ordinary, so each message once. It names
 * the repository or the event type, and nobody.
 */
const warned = new Set<string>();

function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  logger.warn(message);
}

/**
 * From here, a caller who named no workspace and an app whose way in never sets a tenant look the same, and only the
 * first can fix it. So the caller is told to name one, and the log says what the app may have forgotten.
 */
function warnOfMissingTenant(err: MissingTenantIdError | MissingEventTenantError | TenantRequiredError): void {
  warnOnce(err.message);
}

/**
 * What Postgres says of a text or JSON with a NUL, or with a character the database's encoding lacks (NUM-1): no generated
 * statement can cause either, so the caller's value did.
 * The other codes for a wrong value (22P02, 22003, 22007, 22008) stay a crash, as a fault of the app's raises them too.
 */
const INVALID_CHARACTER_CODES = ['22021', '22P05'];
const INVALID_CHARACTER = "A text in the request has a character that can't be saved, such as NUL. Take it out and try again.";

/**
 * The same answer about one row of a list the request sent (PART-4): every place it names in the body is that row's. A
 * body that names none is given the row itself as its `fields`, or nothing would say which row it was.
 */
function atRow(answer: KnownErrorAnswer, place: string): KnownErrorAnswer {
  const { message, ...body } = answer.body as { message?: string; fields?: string; issues?: ReadonlyArray<{ path: string }> };
  const inRow = (name: string): string => (name === '' ? place : `${place}.${name}`);
  const named = body.issues
    ? { issues: body.issues.map((issue) => ({ ...issue, path: inRow(issue.path) })) }
    : { fields: (body.fields ?? '').split(',').map(inRow).join(',') };
  return { ...answer, body: { ...body, ...named, message }, detail: `${place}: ${answer.detail}` };
}

/** What a caller whose write Postgres gave up is told: of the 409s, this one may be sent again as it is. */
const TRY_AGAIN = "This request and another got in each other's way, and the database undid this one. Send it again.";

/** What `err` is answered with, or null when it is a crash. */
export function knownErrorAnswer(err: unknown): KnownErrorAnswer | null {
  const answer = answerOf(err);
  // A transaction given up is the whole request's: no row of it was wrong.
  const place = answer && answer.key !== 'try_again' && placeOf(err);
  return answer && place ? atRow(answer, place) : answer;
}

function answerOf(err: unknown): KnownErrorAnswer | null {
  if (err instanceof IncludeNotAllowedError) {
    // The body a generated Nest controller builds for it: `{ statusCode, error, code, path, message }`.
    return appErrorAnswer(new BadRequestError(err.message, { code: err.code, details: { path: err.path } }), err.code);
  }
  // The repositories' and the event bus's: a row of no workspace can still have an event that must be in one.
  // `TenantRequiredError`: a sign-in that says "in no workspace" (`tenantId: null`), and a row that must be in one.
  if ((err instanceof MissingTenantIdError || err instanceof MissingEventTenantError || err instanceof TenantRequiredError) && err.caller !== null) {
    if (err.caller !== 'nobody') warnOfMissingTenant(err);
    return appErrorAnswer(NO_TENANT_GIVEN[err.caller]());
  }
  if (err instanceof MissingUserIdError && err.caller !== null) {
    const told = NO_USER_GIVEN[err.caller];
    return told && appErrorAnswer(told());
  }
  if (err instanceof CrossUserWriteError && err.caller !== null) {
    // The message names whose row it would be, so the log gets words of its own.
    warnOnce(
      `${err.owner}: a row that would belong to somebody outside the requester's scope was refused. A sign-in that says ` +
        "scope 'org' lists the person themselves in orgUserIds too.",
    );
    return appErrorAnswer(new ForbiddenError("This row would belong to somebody whose rows you can't write.", { code: 'row_of_somebody_else' }));
  }
  if (err instanceof OutOfScopeWriteError) {
    // An upsert onto a key that is there: 409 as a create of it is, and nothing about whose row has it.
    return appErrorAnswer(new ConflictError("A row you can't change has this key already. Nothing was written.", { code: 'key_out_of_reach' }));
  }
  if (err instanceof CrossTenantDeleteError) {
    // The caller can't see the rows that stop it, so it is told that they exist and nothing about whose. The app's own way
    // out is in the log.
    logger.warn(err.message);
    return appErrorAnswer(
      new ConflictError("Rows outside your reach still hang on this one, so it can't be deleted.", { code: 'rows_out_of_reach' }),
    );
  }
  if (err instanceof InvalidInputError) {
    return { key: 'invalid_input', status: err.status, body: validationErrorBody(err.issues), message: err.message, detail: err.message };
  }
  if (err instanceof AppError) return appErrorAnswer(err);
  if (driverErrorOf(err, INVALID_CHARACTER_CODES)) {
    logger.warn(crashLine('the database refused a character of a request', err));
    return appErrorAnswer(new BadRequestError(INVALID_CHARACTER, { code: 'invalid_character' }));
  }
  // By SQLSTATE, not class: a raw statement of the app's own is answered too, and a `GivenUpError` holds the driver's.
  const givenUp = givenUpCauseOf(err);
  if (givenUp) {
    // What was tried here has said so already (`onceMore`).
    if (triesOf(err) === 0) logger.warn(`a transaction was given up (${givenUp.code}): its caller is told to send the request again`);
    return appErrorAnswer(new ConflictError(TRY_AGAIN, { code: 'try_again' }), 'try_again');
  }
  const violation = constraintViolationOf(err);
  if (violation) {
    return { key: violation.code, status: violation.status, body: constraintViolationBody(violation), message: violation.message, detail: violation.detail };
  }
  return null;
}
