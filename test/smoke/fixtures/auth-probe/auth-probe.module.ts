/**
 * Auth-probe module (ADR-043 smoke harness) — copied into the smoke project's
 * `src/` after `subsystem install auth`, then booted over HTTP by
 * `verify-auth-boot.ts`.
 *
 * It exercises the REAL vendored auth runtime end-to-end:
 *   - `AuthModule.forRoot` binds the global `AuthenticatedGuard` (APP_GUARD).
 *   - a dev `IUserContext` resolves a principal from the Authorization header.
 *   - `AccessModule`, which the generated barrel lists, installs the boundary
 *     that enters each request as that principal, with their grants.
 *
 * The guarded route returns the AMBIENT requester's userId — proving the
 * principal propagated THROUGH the guard into handler-scope ALS context, which
 * is exactly what `BaseRepository.scopePredicate()` reads to scope a query.
 *
 * It also mounts the vendored `AuthController` with a stand-in provider, so the
 * harness can run an OAuth connect through it (AUTH-1).
 */
import { Controller, Get, Global, Injectable, Module } from '@nestjs/common';
import {
  AUTH_CONNECTION_GRANT_SINK,
  AuthModule,
  AUTH_USER_CONTEXT,
  Public,
  STRATEGY_REGISTRY,
  type ConnectionGrantInput,
  type IConnectionGrantSink,
  type IProviderStrategy,
  type IUserContext,
  type ProviderStrategyRegistry,
} from '@shared/subsystems/auth';
import { tryGetRequester } from '@shared/base-classes/tenant-context';
import { AccessModule } from '@shared/nest-access.module';

interface HeaderCarrier {
  headers?: Record<string, string | string[] | undefined>;
}

/** Dev IUserContext: the one sign-in token → a fixed principal; anything else → unresolved. */
@Injectable()
export class DevUserContext implements IUserContext {
  async getCurrentUserId(req: unknown): Promise<string> {
    const auth = (req as HeaderCarrier)?.headers?.authorization;
    return auth === 'Bearer probe-token' ? 'probe-user' : '';
  }
}

@Controller('probe')
export class ProbeController {
  // Guarded by the global AuthenticatedGuard. Returns the ambient principal so
  // the harness can assert the principal propagated through the guard.
  @Get('guarded')
  guarded(): { userId: string | null; holds: string[] } {
    const requester = tryGetRequester();
    return { userId: requester?.userId ?? null, holds: [...(requester?.grants?.keys() ?? [])] };
  }

  @Public()
  @Get('public')
  pub(): { ok: true } {
    return { ok: true };
  }
}

/** Every grant the OAuth callback saved, for the harness to read. */
export const savedGrants: ConnectionGrantInput[] = [];

const grantSink: IConnectionGrantSink = {
  createOrUpdateFromOAuthGrant: async (grant) => void savedGrants.push(grant),
};

/** A provider that approves whoever opens its link. */
const strategies: ProviderStrategyRegistry = new Map([
  [
    'probe',
    {
      buildAuthorizeUrl: ({ state }: { state: string }) => `https://provider.example.test/authorize?state=${state}`,
      exchangeCodeForTokens: async ({ code }: { code: string }) => ({ accessToken: `token for ${code}` }),
    } as unknown as IProviderStrategy,
  ],
]);

/** Global: `AuthController` lives in `AuthModule` and resolves these there. */
@Global()
@Module({
  providers: [
    { provide: AUTH_USER_CONTEXT, useClass: DevUserContext },
    { provide: AUTH_CONNECTION_GRANT_SINK, useValue: grantSink },
    { provide: STRATEGY_REGISTRY, useValue: strategies },
  ],
  exports: [AUTH_USER_CONTEXT, AUTH_CONNECTION_GRANT_SINK, STRATEGY_REGISTRY],
})
class AuthProbePortsModule {}

@Module({
  imports: [
    // `notice.read` opens the feed of `feed-probe.module.ts`.
    AccessModule.forRoot({ source: 'config', grants: { member: { 'probe.read': ['tenant'], 'notice.read': ['tenant'] } }, defaultRole: 'member', tenants: false, routed: ['probe'] }),
    AuthProbePortsModule,
    AuthModule.forRoot({
      encryptionKey: 'env',
      oauthStateStore: 'memory',
      enableController: true,
      redirectUriBase: 'http://localhost:3000',
    }),
  ],
  controllers: [ProbeController],
})
export class AuthProbeModule {}
