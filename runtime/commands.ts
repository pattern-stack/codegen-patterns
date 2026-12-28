/**
 * The generated commands' runtime (H-1, `docs/specs/H-1.md`). Framework-free.
 *
 * A generated command runs one use case. What the use case throws for a caller's mistake becomes a refusal here, by
 * one table, so every way in (HTTP, MCP tools, a CLI) refuses the same things the same way: a missing row, an include
 * the route doesn't allow, a malformed request the use case itself refuses, a write the database refuses on a
 * constraint, a workspace the request didn't name. Which errors those are, and the body each gets, is `knownErrorAnswer`'s
 * (`known-errors.ts`), which the Nest target's filter sends too, so a refusal's `data` is the Nest body byte for byte; an
 * HTTP view sends it with the status it names. Anything else is a crash, and throws.
 *
 * One exception: a malformed `id` here is `invalid-input` (the input's `z.guid()`), where the Nest route answers
 * `ParseUUIDPipe`'s body. An HTTP view checks `:id` the way `ParseUUIDPipe` does before it binds the input (H-1b), so
 * over HTTP the body is still Nest's.
 *
 * `ctx.idempotencyKey` is not read yet: H-1d stores a `side-effect` command's outcome per key.
 */
import type { Command, CommandContext, Outcome, Refusal } from '@pattern-stack/wiring/commands';
import { knownErrorAnswer, type KnownErrorKey } from './known-errors';
import { validationErrorBody, type ValidationIssueInput } from './validation-error';

/**
 * How a command is reached over HTTP: its verb and path, which input fields the path, the query and the body carry, and
 * a result's status. The one shape: a derived command's `EntityCommand['http']` is this type, and a hand-written
 * command declares one to be routed (one without isn't).
 */
export interface CommandHttp {
  /** What its operation is filed under in the API document: an entity's `plural:`, or a name of yours. */
  readonly tag: string;
  readonly verb: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly binding: { readonly path: string[]; readonly query: 'all' | string[]; readonly body: boolean };
  readonly success: 200 | 201 | 204;
}

/**
 * Where a hand-written command is offered besides HTTP, and under what name (ADR-051 §2): `{ trpc: 'memberships.add' }`
 * is the procedure `memberships.add`, `{ mcp: 'add_member' }` the tool `add_member`. A way in it does not name does not
 * have it, so writing a command never offers it to an agent by accident.
 */
export interface CommandExpose {
  readonly trpc?: string;
  readonly mcp?: string;
}

/**
 * A command that asks nothing of a workspace (your own workspaces, who you are, a new workspace): it answers whoever is
 * signed in, also where the request names a workspace they aren't in. It runs in no workspace then, and with no role.
 */
export interface WorkspaceFree {
  readonly needsNoWorkspace?: boolean;
}

/**
 * A routed command's success status, by verb: the one owner of what is sent and of what the API document says (HTTP-1).
 * Every routed command's `success`, derived or hand-written. A delete has nothing to answer with: 204, and no body. Where
 * the table differs from what Nest sends by itself, the generated controller prints an `@HttpCode`.
 */
export const SUCCESS_STATUS: Readonly<Record<CommandHttp['verb'], CommandHttp['success']>> = {
  GET: 200,
  POST: 201,
  PATCH: 200,
  DELETE: 204,
};

/** Every reason a generated command refuses with, and what the caller can do instead. */
export const REFUSALS = {
  'invalid-input': 'fix the fields the issues name and try again',
  'bad-request': 'change the request as the message says',
  'include-not-allowed': "ask only for the includes this command's allowlist names (api.includes in the entity YAML)",
  'not-found': 'check the id; list to find the row',
  // Not "or update the row that has it": under a global rule (`tenant: false`) that row may be another tenant's.
  'unique-violation': 'use a value no other row has',
  'foreign-key-violation': 'reference a row that exists',
  'still-referenced': 'delete or re-point the rows that reference it first',
  'check-violation': 'change the request so that no row breaks the rule it names',
  // ID-1's application errors (401, 403, 409).
  unauthenticated: 'sign in, then try again',
  forbidden: 'ask a member who may do this, or use a workspace you can',
  conflict: 'change the request so it no longer conflicts, as the message says',
  // RETRY-1: nothing was saved, and nothing is wrong with the request.
  'try-again': 'send the same request again, as it is',
} as const;

export type RefusalReason = keyof typeof REFUSALS;

/**
 * The most calls one HTTP request may carry, over tRPC and MCP, which both take several. They run at once and share the app's
 * database connections, so without a limit one request keeps everybody else waiting; and a limit on requests counts it as one.
 */
export const CALLS_IN_ONE_REQUEST = 20;

/** Each known error's reason: one `known-errors.ts` or `errors.ts` adds doesn't compile until it's here. */
const REASONS: Readonly<Record<KnownErrorKey, RefusalReason>> = {
  invalid_input: 'invalid-input',
  include_not_allowed: 'include-not-allowed',
  unique_violation: 'unique-violation',
  foreign_key_violation: 'foreign-key-violation',
  still_referenced: 'still-referenced',
  check_violation: 'check-violation',
  try_again: 'try-again',
  400: 'bad-request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not-found',
  409: 'conflict',
};

/** `data` is a response body: an interface (no index signature), so it is taken as an object and carried as one. */
function refusal(reason: RefusalReason, detail: string, data: object): Refusal {
  return { reason, detail, instead: REFUSALS[reason], data: data as Readonly<Record<string, unknown>> };
}

/** The refusal a thrown error is, or null when it is a crash. */
export function refusalOf(err: unknown): Refusal | null {
  const answer = knownErrorAnswer(err);
  return answer && refusal(REASONS[answer.key], answer.detail, answer.body);
}

/** Runs `fn`: its result, or the refusal what it threw is. A crash rethrows. */
export async function attempt<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, result: await fn() };
  } catch (err: unknown) {
    const refused = refusalOf(err);
    if (refused) return { ok: false, refusal: refused };
    throw err;
  }
}

/** The refusal for an input its schema refused. */
export function invalidInput(issues: readonly ValidationIssueInput[]): Refusal {
  return refusal('invalid-input', 'Validation failed', validationErrorBody(issues));
}

/**
 * Call a command from outside: parse the raw input with its schema (a failure is `invalid-input`), then run it. Every
 * way in calls this, never `run` on unparsed input.
 */
export async function invokeCommand<Apis, I, T, Ctx extends CommandContext>(
  command: Command<Apis, I, T, Ctx>,
  apis: Apis,
  raw: unknown,
  ctx: Ctx,
): Promise<Outcome<T>> {
  const parsed = command.input.safeParse(raw);
  if (!parsed.success) return { ok: false, refusal: invalidInput(parsed.error.issues) };
  return command.run(apis, parsed.data, ctx);
}

/**
 * The command a generated view means, checked by its name. A view takes each command by its place in its entity's list,
 * which is another file, written when that entity is generated. After an edit to one entity's YAML and a run for another,
 * the view is new and the list is old, and a place may hold another command: a create that calls delete. The app doesn't
 * start then.
 */
export function expectCommand<C extends { readonly name: string }>(name: string, command: C): C {
  // The types say there is one; an older list may be shorter.
  const found = (command as C | undefined)?.name;
  if (found === name) return command;
  throw new Error(
    `This app's generated files are not all from the same run: the command '${name}' is expected where ${found === undefined ? 'there is none' : `'${found}' is`}. ` +
      'Run `codegen entity new --all`.',
  );
}
