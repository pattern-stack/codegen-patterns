---
to: "<%= schemaPath %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
/**
 * Drizzle schema for the `auth_oauth_state` table — backs the
 * `DrizzleOAuthStateStore` (`state-store.drizzle-backend.ts`).
 *
 * One row per outstanding /connect → /callback dance. Single-use; rows are
 * deleted on consume. An expired row is refused, and stays until something
 * deletes it: `DELETE ... WHERE expires_at < now()` is safe at any time.
 *
 * Columns:
 *   - `state`       — opaque random token, primary key.
 *   - `user_id`     — text (matches the consumer-defined user-id shape;
 *                     the auth subsystem doesn't constrain this to UUID
 *                     because some apps key users by external id).
 *   - `tenant_id`   — the tenant the connect was started in, which the account
 *                     is saved in (AUTH-1); text, as `user_id` is. NULL: none
 *                     was named, or an older release wrote the row. `''`: the
 *                     partition with no tenant, which is a tenant of its own.
 *   - `roles`       — the access roles they had there, which the account is saved
 *                     with (ACCESS-2b-2). `{}`: none. NULL: an older release
 *                     wrote the row, and the app's default role applies.
 *   - `redirect`    — optional post-callback redirect path.
 *   - `browser_key_hash` — SHA-256 of the key the connect gave its browser; the
 *                     callback takes only a browser that holds it (AUTH-1).
 *                     The default, `''`, matches no key: a row an older
 *                     release wrote is refused.
 *   - `expires_at`  — TTL boundary; entries past this are treated as absent.
 *
 * Convention: schema files live at the root of the subsystem dir
 * (mirrors `cache.schema.ts`, `integration-audit.schema.ts`, `domain-events.schema.ts`).
 */
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import type { InferSelectModel } from 'drizzle-orm';

export const authOAuthState = pgTable('auth_oauth_state', {
  state: text('state').primaryKey(),
  userId: text('user_id').notNull(),
  tenantId: text('tenant_id'),
  roles: text('roles').array(),
  redirect: text('redirect'),
  browserKeyHash: text('browser_key_hash').notNull().default(''),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export type AuthOAuthState = InferSelectModel<typeof authOAuthState>;
