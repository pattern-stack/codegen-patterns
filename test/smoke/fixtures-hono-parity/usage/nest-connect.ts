/**
 * The Nest app's half of connecting a provider (AUTH-2): its strategy, by slug. `run-parity-hono.ts` binds it in
 * `app.module.ts`, beside the controller and the starter's module. The Hono app registers nothing by hand.
 */
import { Global, Module } from '@nestjs/common';
import { AcmeMailStrategy } from './shared/acme-mail';
import { STRATEGY_REGISTRY } from './shared/subsystems/auth';

@Global()
@Module({
  providers: [{ provide: STRATEGY_REGISTRY, useValue: new Map([['acme-mail', new AcmeMailStrategy()]]) }],
  exports: [STRATEGY_REGISTRY],
})
export class ProviderStrategiesModule {}
