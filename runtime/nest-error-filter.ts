/**
 * The Nest HTTP answer for an error the runtime knows (`known-errors.ts`): an application error's own status, a 422 or
 * 409 for a write the database refused on a constraint, a 400 for a workspace the request didn't name, instead of the
 * 500 Nest sends for an error it doesn't know.
 *
 * One global filter is the one owner: every path (the generated use cases, a service, a family repository's transaction,
 * hand-written code) surfaces here. Anything else goes to Nest's own handling unchanged (`BaseExceptionFilter`).
 *
 * One, not one per kind of error: Nest runs a single filter for each exception, the first that matches, so two that
 * match the same one answer by the order their modules are listed in.
 *
 * `KnownErrorsModule` registers it (`APP_FILTER`); the generated modules barrel lists it first in `GENERATED_MODULES`,
 * so an app gets it by regenerating, with no edit to its own `main.ts` or `AppModule`.
 */
import { Catch, Module, type ArgumentsHost } from '@nestjs/common';
import { APP_FILTER, BaseExceptionFilter } from '@nestjs/core';
import { databaseStepHint } from './database-steps';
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
}

@Module({
  providers: [{ provide: APP_FILTER, useClass: KnownErrorFilter }],
})
export class KnownErrorsModule {}
