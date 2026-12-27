/**
 * The auth probe's app with the project's live feeds in it: the generated `SyncModule` under the guard `AuthModule` binds to
 * every route. The feed is `notice.yaml`'s. Copied into the smoke project's `src/` beside `auth-probe.module.ts`.
 */
import { Module } from '@nestjs/common';
import { KnownErrorsModule } from '@shared/nest-error-filter';
import { AuthProbeModule } from './auth-probe.module';
import { SyncModule } from './generated/sync/sync.module';

@Module({ imports: [KnownErrorsModule, AuthProbeModule, SyncModule] })
export class FeedProbeModule {}
