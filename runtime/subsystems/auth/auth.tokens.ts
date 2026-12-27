/**
 * Auth subsystem — injection tokens.
 *
 * Following ADR-008 guidance: `Symbol()` tokens for type safety and collision
 * avoidance. Consumers inject these via `@Inject(...)` against the matching
 * protocol interface.
 *
 * Usage:
 * ```typescript
 * constructor(
 *   @Inject(ENCRYPTION_KEY) private readonly key: IEncryptionKey,
 *   @Inject(OAUTH_STATE_STORE) private readonly states: IOAuthStateStore,
 *   @Inject(AUTH_CONNECTION_READER) private readonly reader: IConnectionReader,
 *   @Inject(AUTH_CONNECTION_TOKEN_WRITER) private readonly writer: IConnectionTokenWriter,
 *   @Inject(AUTH_CONNECTION_GRANT_SINK) private readonly grants: IConnectionGrantSink,
 *   @Inject(AUTH_USER_CONTEXT) private readonly userCtx: IUserContext,
 *   @Inject(STRATEGY_REGISTRY) private readonly registry: ProviderStrategyRegistry,
 * ) {}
 * ```
 *
 * `IAuthStrategy` implementations are provider-specific and registered under
 * provider-specific tokens (e.g. `SALESFORCE_AUTH_STRATEGY`,
 * `HUBSPOT_AUTH_STRATEGY`) by each connection module — this subsystem does
 * not mandate a single `AUTH_STRATEGY` token because an app typically has
 * many concurrent strategies, one per provider. They are dispatched through
 * `STRATEGY_REGISTRY` (a `ReadonlyMap<slug, IProviderStrategy>`), populated
 * by per-provider modules via a `useFactory` provider.
 */
import { tokenKey } from '../token-key';

// The app binds its sign-in whether or not it has this subsystem, so the token lives with the runtime's own.
export { AUTH_USER_CONTEXT } from '../../constants/tokens';

// ADR-037: namespaced `Symbol.for(...)` keys so a token matches by VALUE across
// import boundaries — the package copy and a (legacy) vendored copy resolve to
// the SAME symbol, eliminating the dual-package DI-token identity hazard that
// crashed boot once the emitter began emitting `STRATEGY_REGISTRY` as a runtime
// value (RFC-0003 R5). Matches the convention surface packages already use.
export const ENCRYPTION_KEY = Symbol.for(tokenKey('auth', 'encryption-key'));
export const OAUTH_STATE_STORE = Symbol.for(tokenKey('auth', 'oauth-state-store'));
export const AUTH_CONNECTION_READER = Symbol.for(tokenKey('auth', 'connection-reader'));
export const AUTH_CONNECTION_TOKEN_WRITER = Symbol.for(tokenKey('auth', 'connection-token-writer'));
export const AUTH_CONNECTION_GRANT_SINK = Symbol.for(tokenKey('auth', 'connection-grant-sink'));
export const STRATEGY_REGISTRY = Symbol.for(tokenKey('auth', 'strategy-registry'));
/**
 * Holds the resolved `AuthModuleOptions` (used by `AuthController` to read
 * `redirectUriBase` for building per-provider callback URIs).
 */
export const AUTH_OPTIONS = Symbol.for(tokenKey('auth', 'options'));
