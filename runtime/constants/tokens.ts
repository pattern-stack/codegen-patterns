/**
 * NestJS injection tokens
 *
 * Used with @Inject() decorator in concrete repository constructors.
 */

/**
 * Injection token for the Drizzle ORM database client.
 *
 * Usage in concrete repositories:
 * ```typescript
 * constructor(@Inject(DRIZZLE) db: DrizzleClient) { super(db); }
 * ```
 */
export const DRIZZLE = 'DRIZZLE' as const;

/**
 * Injection token for the event bus (IEventBus).
 *
 * Optional — only resolved when EventsModule.forRoot() is registered.
 * BaseService uses this with @Optional() to emit lifecycle events
 * without requiring the events subsystem to be installed.
 *
 * Usage in services/use cases:
 * ```typescript
 * @Optional() @Inject(EVENT_BUS) eventBus?: IEventBus
 * ```
 */
export const EVENT_BUS = 'EVENT_BUS' as const;

/**
 * Injection token for the app's access step (`GrantResolver`, `runtime/access/`): who a piece of work runs as, with what
 * their roles grant.
 *
 * Provided globally by the `AccessModule` the generated modules barrel lists. A way in takes it and calls `runAs`:
 * ```typescript
 * constructor(@Inject(ACCESS) private readonly access: GrantResolver) {}
 * nightly() { return this.access.runAs(systemActor(tenantId), () => this.invoices.sendDue()); }
 * ```
 */
export const ACCESS = 'ACCESS' as const;

/**
 * Injection token for the app's sign-in (`IUserContext`, `runtime/user-context.ts`). The app binds it in its AppModule:
 * ```typescript
 * { provide: AUTH_USER_CONTEXT, useClass: SessionUserContext }
 * ```
 * The same symbol from any copy of this file (ADR-037).
 */
export const AUTH_USER_CONTEXT = Symbol.for('@pattern-stack/codegen.auth.user-context');

/**
 * Injection token for who a request is from (`RequesterOf`, `runtime/nest-access.module.ts`), for code with a request the
 * HTTP boundary never saw, such as a socket's handshake. With their grants, or `NOBODY`:
 * ```typescript
 * constructor(@Inject(REQUESTER_OF) private readonly requesterOf: RequesterOf, @Inject(ACCESS) private readonly access: GrantResolver) {}
 * async onMessage(client: Socket) { return this.access.runAs(await this.requesterOf(client.request), () => this.orders.list()); }
 * ```
 */
export const REQUESTER_OF = 'REQUESTER_OF' as const;
