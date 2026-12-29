/**
 * The Nest HTTP answer for an error the runtime knows (`known-errors.ts`): an application error's own status, a 422 or
 * 409 for a write the database refused on a constraint, a 400 for a workspace the request didn't name, instead of the
 * 500 Nest sends for an error it doesn't know.
 *
 * One global filter is the one owner: every path (the generated use cases, a service, a family repository's transaction,
 * hand-written code) surfaces here. Anything else goes to Nest's own handling (`BaseExceptionFilter`): its answer, its
 * logger and its one line for a crash, which says `crashLine`'s text in the place of the error.
 *
 * One, not one per kind of error: Nest runs a single filter for each exception, the first that matches, so two that
 * match the same one answer by the order their modules are listed in.
 *
 * `KnownErrorsModule` registers it (`APP_FILTER`); the generated modules barrel lists it first in `GENERATED_MODULES`,
 * so an app gets it by regenerating, with no edit to its own `main.ts` or `AppModule`.
 */
import { Catch, Module, type ArgumentsHost } from '@nestjs/common';
import { APP_FILTER, BaseExceptionFilter } from '@nestjs/core';
import { crashLine, databaseStepHint } from './database-steps';
import { knownErrorAnswer } from './known-errors';
import { createLogger } from './logger';

const logger = createLogger('database');

@Catch()
export class KnownErrorFilter extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    const answer = host.getType() === 'http' ? knownErrorAnswer(exception) : null;
    const adapter = this.httpAdapterHost?.httpAdapter ?? this.applicationRef;
    if (answer === null || adapter === undefined) {
      const hint = databaseStepHint(exception);
      if (hint !== null) logger.error(hint);
      super.catch(exception, host);
      return;
    }
    const response = host.switchToHttp().getResponse();
    if (adapter.isHeadersSent(response)) {
      adapter.end(response);
      return;
    }
    adapter.reply(response, answer.body, answer.status);
  }

  /** Nest logs the message and stack of what it is given, so it is given the line and no stack. */
  override handleUnknownError(...[exception, host, applicationRef]: Parameters<BaseExceptionFilter['handleUnknownError']>): void {
    if (this.isHttpError(exception)) return super.handleUnknownError(exception, host, applicationRef);
    const crash = new Error(crashLine(`${requestOf(host)} crashed`, exception));
    crash.stack = undefined;
    super.handleUnknownError(crash, host, applicationRef);
  }
}

/** `DELETE /orders/…`, without the query string, which holds what the caller sent. */
function requestOf(host: ArgumentsHost): string {
  if (host.getType() !== 'http') return 'a request';
  const { method, originalUrl, url } = host.switchToHttp().getRequest<{ method?: string; originalUrl?: string; url?: string }>();
  return `${method} ${(originalUrl ?? url ?? '').split('?')[0]}`;
}

@Module({
  providers: [{ provide: APP_FILTER, useClass: KnownErrorFilter }],
})
export class KnownErrorsModule {}
