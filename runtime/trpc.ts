/**
 * The tRPC view of the commands (TRPC-1, ADR-051): the only code that knows tRPC. A procedure is one line onto one
 * command. It checks no permission, filters no row, validates nothing and words no error: the service, the repository, the
 * command's schema and its refusal do.
 *
 * - **Input.** A procedure takes what the command's schema accepts before its defaults, typed. At runtime it passes the
 *   input on as it came, and `invokeCommand` checks it, so an invalid input is refused as it is over REST.
 * - **Output.** The command's result, typed as it arrives: a moment is an ISO string, a day with no time `2027-03-12`.
 * - **A refusal** is a `TRPCError` whose code follows its status, with `error.data.refusal`: the reason, what happened,
 *   what to do instead, and the body REST answers it with (all but a malformed id's: `TrpcRefusal.body`).
 * - **Who is asking** is resolved once per request, before anything runs, by the step every way in shares (WAYS-1).
 */
import { initTRPC, TRPCError, type TRPC_ERROR_CODE_KEY } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { AnyRouter } from '@trpc/server';
import type { z } from 'zod';
import type { Command, Outcome, Refusal } from '@pattern-stack/wiring/commands';
import type { GrantResolver } from './access/grant-resolver';
import { withNoRequester, withRequester, type RequesterContext } from './base-classes/tenant-context';
import { attempt, expectCommand, invokeCommand } from './commands';
import type { ConstraintViolationStatus } from './db-constraint-errors';
import type { AppErrorStatus } from './errors';
import { createLogger } from './logger';
import { factsOf, resolveRequester, type RequesterPort, type WayInHandler } from './requester';

const logger = createLogger('trpc');

/** What a client reads at `error.data.refusal`. */
export interface TrpcRefusal {
  readonly reason: string;
  readonly detail: string;
  readonly instead: string;
  /**
   * The body REST answers the same refusal with. A malformed `id` is the one that differs: a REST route answers it before
   * the command does (`runtime/commands.ts`), and here it is the input's own issues.
   */
  readonly body: Readonly<Record<string, unknown>>;
}

/** The statuses a command's refusal can have: an application error's, and a write the database refused. */
type RefusalStatus = AppErrorStatus | ConstraintViolationStatus;

/** A refusal's code, by the status its body names. A status a refusal gains doesn't compile until it's here. */
export const TRPC_CODES: Readonly<Record<RefusalStatus, TRPC_ERROR_CODE_KEY>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'UNPROCESSABLE_CONTENT',
};

/** The error a refusal is answered with: what the formatter below reads it from is its `cause`. */
class RefusalCause extends Error {
  constructor(readonly refusal: TrpcRefusal) {
    super(refusal.detail);
  }
}

/** A refusal as the error tRPC answers. One whose body names no status of ours is a mistake in the app: a crash. */
export function trpcError({ reason, detail, instead, data }: Refusal): TRPCError {
  const code = TRPC_CODES[data?.['statusCode'] as RefusalStatus] as TRPC_ERROR_CODE_KEY | undefined;
  if (data === undefined || code === undefined) {
    throw new Error(`trpc: refusal '${reason}' carries no status a refusal can have in its body (${JSON.stringify(data)})`);
  }
  return new TRPCError({ code, message: detail, cause: new RefusalCause({ reason, detail, instead, body: data }) });
}

/** What every procedure is called with: the composed app. */
interface TrpcContext {
  readonly app: unknown;
}

const t = initTRPC.context<TrpcContext>().create({
  // No stack in an answer, whatever NODE_ENV says.
  isDev: false,
  errorFormatter({ shape, error }) {
    if (error.cause instanceof RefusalCause) return { ...shape, data: { ...shape.data, refusal: error.cause.refusal } };
    // Not a refusal: a crash says nothing of what happened inside, and tRPC's own refusals (no such procedure, a body that
    // isn't JSON, a query sent as a mutation) keep their words.
    return { ...shape, message: error.code === 'INTERNAL_SERVER_ERROR' ? 'Internal server error' : shape.message, data: { ...shape.data, refusal: undefined as TrpcRefusal | undefined } };
  },
});

export const router = t.router;

/** A command that keeps its schema's own type (`defineCommand`), which is what says what a caller may send. */
type TypedCommand<Apis, S extends z.ZodType, T> = Command<Apis, z.output<S>, T> & { readonly input: S };

/** An object's named fields: a list and a search accept any other key too, and a misspelt filter should not compile. */
type Named<T> = string extends keyof T ? { [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K] } : T;

/** What a caller sends: the schema's input. Nothing at all where every field is optional. */
type Sent<S extends z.ZodType> = {} extends Named<z.input<S>> ? Named<z.input<S>> | void : Named<z.input<S>>;

/**
 * What anything but a refusal is thrown as: a crash, which says nothing of what happened inside and is logged. An error of
 * tRPC's own, thrown inside an operation, is one too: passed on as it is, tRPC would answer with its code and its message.
 */
function crashed(cause: unknown): never {
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', cause });
}

/** A result as it is sent, where that is not simply its JSON: a command over rows that hold a day (`runtime/days.ts`). */
type Written = (result: unknown) => unknown;

/**
 * Runs a command as every way in does. A refusal is thrown as tRPC's error, a crash as `crashed`. `T` stays the
 * command's own result: tRPC types a `Date` as the string it is sent as, whichever of the two spellings that is.
 */
async function run<Apis, I, T>(command: Command<Apis, I, T>, apis: Apis, input: unknown, written?: Written): Promise<T> {
  const outcome: Outcome<T> = await invokeCommand(command, apis, input ?? {}, {}).catch(crashed);
  if (!outcome.ok) throw trpcError(outcome.refusal);
  return written ? (written(outcome.result) as T) : outcome.result;
}

/** The input as it came: its type is the schema's, and its check is `invokeCommand`'s alone. */
const asSent = <S extends z.ZodType>() => (raw: unknown) => raw as Sent<S>;

/**
 * A `read` command as a query. `name` is the command it means (`expectCommand`), `apis` finds what it runs on in the
 * composed app, and `written` says how its result is sent.
 */
export function query<App, Apis, S extends z.ZodType, T>(name: string, command: TypedCommand<Apis, S, T>, apis: (app: App) => Apis, written?: Written) {
  expectCommand(name, command);
  return t.procedure.input(asSent<S>()).query(({ ctx, input }) => run(command, apis(ctx.app as App), input, written));
}

/** Any other command as a mutation. */
export function mutation<App, Apis, S extends z.ZodType, T>(name: string, command: TypedCommand<Apis, S, T>, apis: (app: App) => Apis, written?: Written) {
  expectCommand(name, command);
  return t.procedure.input(asSent<S>()).mutation(({ ctx, input }) => run(command, apis(ctx.app as App), input, written));
}

/**
 * The router as a way in the HTTP layer mounts. `requester` is the app's port, or null for an app where who is asking
 * decides nothing (`createApp` refuses to start one where it does). A refused requester is every call's error, in a batch
 * too; one that was never resolved never runs as nobody. `access` is the app's `access` system: what a requester may do is
 * added there, once, before anything runs.
 */
export function trpcWayIn(appRouter: AnyRouter, app: unknown, requester: RequesterPort | null, access: GrantResolver): WayInHandler {
  return async (request, endpoint) => {
    const serve = (createContext: () => TrpcContext) =>
      fetchRequestHandler({
        endpoint,
        req: request,
        router: appRouter,
        createContext,
        onError: ({ error, path }) => {
          if (error.code === 'INTERNAL_SERVER_ERROR') logger.error(`${path ?? 'a request'} crashed`, error.cause ?? error);
        },
      });
    if (requester === null) return withNoRequester(() => serve(() => ({ app })));
    let asking: Outcome<RequesterContext>;
    try {
      asking = await attempt(() => resolveRequester(requester, access, factsOf(request)));
    } catch (cause: unknown) {
      return serve(() => crashed(cause));
    }
    if (!asking.ok) {
      const refused = trpcError(asking.refusal);
      return serve(() => {
        throw refused;
      });
    }
    return withRequester(asking.result, () => serve(() => ({ app })));
  };
}
