/**
 * AuthModule — DynamicModule factory for the auth subsystem.
 *
 * Wires the pluggable backends the subsystem ships with:
 *   - `ENCRYPTION_KEY`      → `EnvEncryptionKey` (AES-256-GCM from env)
 *   - `OAUTH_STATE_STORE`   → `MemoryOAuthStateStore` (dev/tests) or
 *                             `DrizzleOAuthStateStore` (prod, requires
 *                             DRIZZLE provider).
 *   - `AUTH_OPTIONS`        → resolved options bag (used by AuthController
 *                             for `redirectUriBase`).
 *
 * The connection-store ports (`AUTH_CONNECTION_READER`,
 * `AUTH_CONNECTION_TOKEN_WRITER`, `AUTH_CONNECTION_GRANT_SINK`),
 * `AUTH_USER_CONTEXT`, and `STRATEGY_REGISTRY` are deliberately **not**
 * wired here — they are always consumer-specific:
 *   - connection-store ports adapt the consumer's `connections` storage;
 *   - `IUserContext` adapts the app's session/JWT scheme;
 *   - `STRATEGY_REGISTRY` is populated from the per-provider strategy
 *     classes the consumer maintains.
 *
 * Consumers provide them in their app module (or by importing the
 * `auth-integrations` starter, which binds the three connection-store
 * ports off a single canonical entity).
 *
 * Usage in AppModule:
 * ```typescript
 * AuthModule.forRoot({
 *   encryptionKey: 'env',
 *   oauthStateStore: 'memory',          // or 'drizzle'
 *   enableController: true,
 *   redirectUriBase: 'http://localhost:3000',
 * });
 * ```
 *
 * `global: true` means other modules don't need to re-import AuthModule to
 * inject the auth tokens.
 */
import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import {
  AUTH_OPTIONS,
  ENCRYPTION_KEY,
  OAUTH_STATE_STORE,
} from './auth.tokens';
import { EnvEncryptionKey } from './backends/encryption-key/env';
import { MemoryOAuthStateStore } from './backends/state-store.memory-backend';
import { DrizzleOAuthStateStore } from './backends/state-store.drizzle-backend';
import { AuthController } from './controllers/auth.controller';
import { AuthenticatedGuard } from './guards/authenticated.guard';
import { DRIZZLE } from '../../constants/tokens';
import type { DrizzleClient } from '../../types/drizzle';
import { useNestLogger } from '../../nest-logger';

// The runtime's logger port prints through Nest's Logger in a Nest app (PW-0): a refused OAuth callback is logged.
useNestLogger();

type EncryptionKeyChoice =
  | 'env'
  | Omit<Provider, 'provide'>;

type OAuthStateStoreChoice =
  | 'memory'
  | 'drizzle'
  | Omit<Provider, 'provide'>;

export interface AuthModuleOptions {
  /** `'env'` (default) or a full provider definition (e.g. `{ useClass: MyKmsEncryptionKey }`). */
  encryptionKey?: EncryptionKeyChoice;
  /**
   * `'memory'` (default — tests/dev) or `'drizzle'` (prod, requires DRIZZLE
   * provider) or a full provider definition for a custom impl.
   */
  oauthStateStore?: OAuthStateStoreChoice;
  /**
   * Mount `AuthController` (`/auth/:provider/connect` + `/callback`).
   * Default `false` — apps that hand-roll connect/callback (rare) or that
   * use the subsystem only for the refresh path can opt out.
   */
  enableController?: boolean;
  /**
   * Public base URL of the API server. Used to construct per-provider
   * callback URIs as `${redirectUriBase}/auth/:provider/callback`. People must
   * open `/auth/:provider/connect` on this same host: the cookie that ties a
   * connect to its browser is this host's only (AUTH-1).
   * Required when `enableController: true`.
   */
  redirectUriBase?: string;
}

function resolveEncryptionKeyProvider(choice: EncryptionKeyChoice): Provider {
  if (choice === 'env') {
    return { provide: ENCRYPTION_KEY, useClass: EnvEncryptionKey };
  }
  return { provide: ENCRYPTION_KEY, ...choice } as Provider;
}

function resolveOAuthStateStoreProvider(
  choice: OAuthStateStoreChoice,
): Provider {
  if (choice === 'memory') {
    return { provide: OAUTH_STATE_STORE, useClass: MemoryOAuthStateStore };
  }
  if (choice === 'drizzle') {
    return {
      provide: OAUTH_STATE_STORE,
      useFactory: (db: DrizzleClient | null) => {
        if (!db) {
          throw new Error(
            "AuthModule.forRoot: oauthStateStore: 'drizzle' selected but DRIZZLE provider is not available. " +
              'Ensure DatabaseModule (or another provider exposing DRIZZLE) is imported before AuthModule.forRoot.',
          );
        }
        return new DrizzleOAuthStateStore(db);
      },
      inject: [{ token: DRIZZLE, optional: true }],
    };
  }
  return { provide: OAUTH_STATE_STORE, ...choice } as Provider;
}

@Module({})
export class AuthModule {
  static forRoot(options: AuthModuleOptions = {}): DynamicModule {
    const resolved: AuthModuleOptions = {
      encryptionKey: options.encryptionKey ?? 'env',
      oauthStateStore: options.oauthStateStore ?? 'memory',
      enableController: options.enableController ?? false,
      redirectUriBase: options.redirectUriBase,
    };

    if (resolved.enableController && !resolved.redirectUriBase) {
      throw new Error(
        'AuthModule.forRoot: redirectUriBase is required when enableController: true',
      );
    }

    const encryptionKeyProvider = resolveEncryptionKeyProvider(
      resolved.encryptionKey!,
    );
    const oauthStateStoreProvider = resolveOAuthStateStoreProvider(
      resolved.oauthStateStore!,
    );
    const optionsProvider: Provider = {
      provide: AUTH_OPTIONS,
      useValue: resolved,
    };

    // Closed-by-default data plane (ADR-043 §2): bind the global authentication
    // guard so every route requires a verified ambient principal. There is no
    // option to disable it while auth is installed — the only route-level escape
    // is the explicit, greppable `@Public()` decorator.
    const guardProvider: Provider = {
      provide: APP_GUARD,
      useClass: AuthenticatedGuard,
    };

    return {
      module: AuthModule,
      global: true,
      providers: [
        encryptionKeyProvider,
        oauthStateStoreProvider,
        optionsProvider,
        guardProvider,
      ],
      controllers: resolved.enableController ? [AuthController] : [],
      exports: [ENCRYPTION_KEY, OAUTH_STATE_STORE, AUTH_OPTIONS],
    };
  }
}
