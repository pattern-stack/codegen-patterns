/**
 * Auth subsystem — public API.
 *
 * Protocol → Backend → Factory, per ADR-008 + ADR-031. Imports:
 *
 * ```typescript
 * import {
 *   AuthModule,
 *   AuthController,
 *   AuthenticatedGuard,
 *   Public,
 *   ENCRYPTION_KEY,
 *   OAUTH_STATE_STORE,
 *   AUTH_CONNECTION_READER,
 *   AUTH_CONNECTION_TOKEN_WRITER,
 *   AUTH_CONNECTION_GRANT_SINK,
 *   AUTH_USER_CONTEXT,
 *   STRATEGY_REGISTRY,
 *   AUTH_OPTIONS,
 *   OAuth2RefreshStrategy,
 *   withAuthRetry,
 *   startOAuthConnect,
 *   finishOAuthConnect,
 *   forgetOAuthConnect,
 *   ConnectionBrokenError,
 *   SessionExpiredError,
 *   OAuthStateError,
 *   type IAuthStrategy,
 *   type IEncryptionKey,
 *   type IOAuthStateStore,
 *   type OAuthStateRecord,
 *   type IConnectionReader,
 *   type IConnectionTokenWriter,
 *   type IConnectionGrantSink,
 *   type ConnectionGrantInput,
 *   type IUserContext,
 *   type IProviderStrategy,
 *   type ProviderStrategyRegistry,
 *   type ExchangedTokens,
 * } from '@pattern-stack/codegen/runtime/subsystems/auth/index';
 * ```
 */

// The Nest-free half of the API (PW-0): protocols, tokens, runtime, schema,
// backends.
export * from './core';

// Controller
export { AuthController } from './controllers/auth.controller';

// Guard — closed-by-default data-plane authentication (ADR-043)
export { AuthenticatedGuard } from './guards/authenticated.guard';
// One definition for this guard and the one on the generated controllers.
export { Public, IS_PUBLIC_KEY } from '../../nest-signed-in.guard';

// Middleware — RequesterContext boundary (bridges auth → ambient tenant scope)
export {
  installRequesterContext,
  makeRequesterContextMiddleware,
  resolveRequesterContext,
  resolveUserContext,
  type RequesterContextOptions,
} from './middleware/requester-context';

// Module
export { AuthModule, type AuthModuleOptions } from './auth.module';
