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
