/**
 * Drizzle schema for the scaffold test harness.
 *
 * Re-exports the generated tables from codegen output so that drizzle-kit push
 * can create them in Docker Postgres. (Under Drizzle 1.0 the
 * client no longer takes a `schema` — `drizzle({ client })` — so this barrel
 * exists for kit and for test code that imports tables directly, not for the
 * client constructor. DRZ-2, #584.)
 *
 * The import path uses the @gen alias (maps to repo root via tsconfig.json).
 * After running codegen, the entity file lives at:
 *   <repo-root>/modules/contacts/contact.entity.ts
 */
export * from '@gen/modules/contacts/contact.entity';
// REL-1 (#586): the related set the relations round-trip traverses.
export * from '@gen/modules/accounts/account.entity';
export * from '@gen/modules/opportunities/opportunity.entity';
export * from '@gen/modules/opportunity-contacts/opportunity-contact.entity';
// PART-3: links as entities: a contact at an account over time, one contact and another, and one between a user's own row
// and a tenant's.
export * from '@gen/modules/employments/employment.entity';
export * from '@gen/modules/contact-links/contact-link.entity';
export * from '@gen/modules/persons/person.entity';
export * from '@gen/modules/organizations/organization.entity';
export * from '@gen/modules/person-organizations/person-organization.entity';
// REL-2 (#587): the SCOPED graph the leak tests traverse (tenant + soft-delete +
// user-tracking on every entity, a junction at depth 3). NAME-2 (#695) emits
// kebab module paths; the TABLES stay snake (`site_sensors`).
export * from '@gen/modules/regions/region.entity';
export * from '@gen/modules/sites/site.entity';
export * from '@gen/modules/sensors/sensor.entity';
export * from '@gen/modules/site-sensors/site-sensor.entity';
// LINK-1: a link between a global and a tenant-scoped entity, and one that syncs from a provider.
export * from '@gen/modules/account-work-sites/account-work-site.entity';
export * from '@gen/modules/org-lead-smart-lights/org-lead-smart-light.entity';
// PART-1 (ADR-048 §2): a tenant-scoped owner and its part, pinned to one tenant by a composite key.
export * from '@gen/modules/work-orders/work-order.entity';
export * from '@gen/modules/work-order-lines/work-order-line.entity';
// PART-2: a part of a part, for the owner chain (a note follows its line, which follows its work order).
export * from '@gen/modules/work-order-line-notes/work-order-line-note.entity';
// PART-2: a third entity referring to a part; a user-tracking, soft-delete owner whose part is a family base.
export * from '@gen/modules/inspections/inspection.entity';
export * from '@gen/modules/checklists/checklist.entity';
export * from '@gen/modules/checklist-items/checklist-item.entity';
export * from '@gen/modules/checklist-photos/checklist-photo.entity';
// FAM-1: a family whose children leave with an owner of their own (hard delete, two levels, soft delete, another user).
export * from '@gen/modules/albums/album.entity';
export * from '@gen/modules/album-items/album-item.entity';
export * from '@gen/modules/item-tags/item-tag.entity';
export * from '@gen/modules/shelves/shelf.entity';
export * from '@gen/modules/photo-rolls/photo-roll.entity';
export * from '@gen/modules/film-stocks/film-stock.entity';
export * from '@gen/modules/photo-items/photo-item.entity';
export * from '@gen/modules/scanners/scanner.entity';
export * from '@gen/modules/scan-items/scan-item.entity';
export * from '@gen/modules/clip-reels/clip-reel.entity';
export * from '@gen/modules/clip-items/clip-item.entity';
export * from '@gen/modules/print-orders/print-order.entity';
export * from '@gen/modules/annotations/annotation.entity';
export * from '@gen/modules/photo-notes/photo-note.entity';
// VERSION-1: a price list with versions: a tree of parts, a family child and an inner tree under one, and an owner whose
// versions an engine publishes.
export * from '@gen/modules/price-lists/price-list.entity';
export * from '@gen/modules/price-regions/price-region.entity';
export * from '@gen/modules/price-changes/price-change.entity';
export * from '@gen/modules/diary-entries/diary-entry.entity';
export * from '@gen/modules/handbook-remarks/handbook-remark.entity';
export * from '@gen/modules/price-list-versions/price-list-version.entity';
export * from '@gen/modules/price-sections/price-section.entity';
export * from '@gen/modules/price-lines/price-line.entity';
export * from '@gen/modules/price-rules/price-rule.entity';
export * from '@gen/modules/price-quotes/price-quote.entity';
export * from '@gen/modules/volume-rules/volume-rule.entity';
export * from '@gen/modules/surveys/survey.entity';
export * from '@gen/modules/survey-versions/survey-version.entity';
export * from '@gen/modules/survey-questions/survey-question.entity';
export * from '@gen/modules/tariffs/tariff.entity';
export * from '@gen/modules/tariff-versions/tariff-version.entity';
export * from '@gen/modules/tariff-rates/tariff-rate.entity';
export * from '@gen/modules/handbooks/handbook.entity';
export * from '@gen/modules/handbook-versions/handbook-version.entity';
export * from '@gen/modules/handbook-pages/handbook-page.entity';
export * from '@gen/modules/handbook-notes/handbook-note.entity';
export * from '@gen/modules/handbook-assets/handbook-asset.entity';
export * from '@gen/modules/handbook-covers/handbook-cover.entity';
export * from '@gen/modules/handbook-drawings/handbook-drawing.entity';
export * from '@gen/modules/survey-replies/survey-reply.entity';
// USER-1: `user_tracking` alone, with a declared `user_id`, synced from a provider, and on a family base.
export * from '@gen/modules/memo-books/memo-book.entity';
export * from '@gen/modules/memos/memo.entity';
export * from '@gen/modules/pins/pin.entity';
export * from '@gen/modules/synced-memos/synced-memo.entity';
export * from '@gen/modules/cards/card.entity';
export * from '@gen/modules/photo-cards/photo-card.entity';
export * from '@gen/modules/attachments/attachment.entity';
export * from '@gen/modules/scans/scan.entity';
export * from '@gen/modules/crew-members/crew-member.entity';
export * from '@gen/modules/shifts/shift.entity';
// USER-1: the sign-in starter's own YAML, through a symlink, so its store runs here over what codegen emits for it.
export * from '@gen/modules/connections/connection.entity';
// FAM-1: a family whose children leave with an owner of their own (hard delete, two levels, soft delete, another user).
export * from '@gen/modules/albums/album.entity';
export * from '@gen/modules/album-items/album-item.entity';
export * from '@gen/modules/item-tags/item-tag.entity';
export * from '@gen/modules/shelves/shelf.entity';
export * from '@gen/modules/photo-rolls/photo-roll.entity';
export * from '@gen/modules/film-stocks/film-stock.entity';
export * from '@gen/modules/photo-items/photo-item.entity';
export * from '@gen/modules/scanners/scanner.entity';
export * from '@gen/modules/scan-items/scan-item.entity';
export * from '@gen/modules/clip-reels/clip-reel.entity';
export * from '@gen/modules/clip-items/clip-item.entity';
export * from '@gen/modules/print-orders/print-order.entity';
// SHAPES-1: the work order's referred entities (one with a declared reference, one with `api: false`).
export * from '@gen/modules/work-sites/work-site.entity';
export * from '@gen/modules/vendors/vendor.entity';
// CAP-2: a call's two roles onto one actor, read through the repository (`role-reads.test.ts`).
export * from '@gen/modules/agents/agent.entity';
export * from '@gen/modules/calls/call.entity';
// #511: field `unique: true` -> a unique index, per tenant under `tenant_scoped`.
export * from '@gen/modules/account-profiles/account-profile.entity';
export * from '@gen/modules/asset-tags/asset-tag.entity';
// #784: partial unique indexes (revision) and the tenant NULLS NOT DISTINCT default (category).
export * from '@gen/modules/revisions/revision.entity';
export * from '@gen/modules/categories/category.entity';
// DDL-1: `indexes:`, `checks:` and `min` / `max`, read back from the database.
export * from '@gen/modules/invoices/invoice.entity';
// #791: `pattern: Integrated` + an adopted tenant column (organization_id) — the ON CONFLICT target.
export * from '@gen/modules/org-leads/org-lead.entity';
// An Integrated entity under a parent that is not integrated: the write carries the parent's local id.
export * from '@gen/modules/households/household.entity';
export * from '@gen/modules/smart-lights/smart-light.entity';
export * from '@gen/modules/rooms/room.entity';
export * from '@gen/modules/region-beacons/region-beacon.entity';
// A family whose base tracks external ids, and an Integrated entity under its child.
export * from '@gen/modules/devices/device.entity';
export * from '@gen/modules/lamps/lamp.entity';
export * from '@gen/modules/lamp-scenes/lamp-scene.entity';
// IDENT-1: a synced row's identity in its own tenant, its parents looked up there, and a natural key with an optional column.
export * from '@gen/modules/suppliers/supplier.entity';
export * from '@gen/modules/assets/asset.entity';
export * from '@gen/modules/vehicles/vehicle.entity';
export * from '@gen/modules/purchases/purchase.entity';
export * from '@gen/modules/tag-aliases/tag-alias.entity';
export * from '@gen/modules/unit-aliases/unit-alias.entity';
// UPSERT-1: the custom-field pair (plain and tenant-scoped), and what a batch upsert must hold to: a tenant, a user, a kind, an owner.
export * from '@gen/modules/attribute-definitions/attribute-definition.entity';
export * from '@gen/modules/attribute-values/attribute-value.entity';
export * from '@gen/modules/tenant-attribute-values/tenant-attribute-value.entity';
export * from '@gen/modules/preferences/preference.entity';
export * from '@gen/modules/label-templates/label-template.entity';
export * from '@gen/modules/checklist-tags/checklist-tag.entity';
export * from '@gen/modules/day-notes/day-note.entity';
export * from '@gen/modules/flyers/flyer.entity';
export * from '@gen/modules/kiosks/kiosk.entity';
export * from '@gen/modules/gadgets/gadget.entity';
export * from '@gen/modules/coins/coin.entity';
// #796: timestamptz columns, and the `timezone: false` opt-out (appointment).
export * from '@gen/modules/appointments/appointment.entity';
// #845: behavior columns switched to `timestamp without time zone` (ledger_entry).
export * from '@gen/modules/ledger-entries/ledger-entry.entity';
// RFC-0006 (#875): joined-table inheritance. Two families (communication, communication_part) and the
// `match:` / `choices_of:` entities around them.
export * from '@gen/modules/communications/communication.entity';
export * from '@gen/modules/meetings/meeting.entity';
export * from '@gen/modules/emails/email.entity';
export * from '@gen/modules/email-threads/email-thread.entity';
export * from '@gen/modules/meeting-transcripts/meeting-transcript.entity';
export * from '@gen/modules/communication-parts/communication-part.entity';
export * from '@gen/modules/transcript-communication-parts/transcript-communication-part.entity';
export * from '@gen/modules/email-communication-parts/email-communication-part.entity';
export * from '@gen/modules/message-communication-parts/message-communication-part.entity';
export * from '@gen/modules/communication-participant-roles/communication-participant-role.entity';
export * from '@gen/modules/communication-participants/communication-participant.entity';
export * from '@gen/modules/parties/party.entity';
export * from '@gen/modules/communication-notes/communication-note.entity';
// Gate 2.5 D4: a scaffold-only soft-delete family with a base-only kind (`memo`).
export * from '@gen/modules/documents/document.entity';
export * from '@gen/modules/report-documents/report-document.entity';
// #780 (#875 S4): a plain `natural_key` entity — the single-row upsert, tenant-scoped, soft-deletable, user-tracked.
export * from '@gen/modules/catalog-entries/catalog-entry.entity';
// Gate 2.5 D4: a scaffold-only soft-delete family with a base-only kind (`memo`).
export * from '@gen/modules/documents/document.entity';
export * from '@gen/modules/report-documents/report-document.entity';

// Subsystem schemas come from `@shared/*` — i.e. `runtime/subsystems/*`, the
// real source — NOT from a vendored copy generated into the repo root. One
// copy, nothing to install, nothing to clean up (GATE-1, #599).
//
// Re-exported WHOLESALE, not table-by-table: drizzle-kit only creates what it
// can see, so a table added to a schema later is pushed too.
export * from '@shared/subsystems/events/domain-events.schema';
// JOBS-3: the job tables are @pattern-stack/jobs' own (text columns, no pgEnums).
export {
  jobItemResults,
  jobRunCalls,
  jobRunChunks,
  jobRunEvents,
  jobRunItems,
  jobRunSteps,
  jobRuns,
  jobRunValues,
} from '@pattern-stack/jobs/postgres';
export * from '@shared/subsystems/cache/cache.schema';

// ============================================================================
// Family base class test tables
// ============================================================================

import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql, type InferSelectModel } from 'drizzle-orm';

/** Synced family test table */
export const crmEntities = pgTable('crm_entities', {
  id: uuid('id').primaryKey().defaultRandom(),
  externalId: text('external_id'),
  provider: text('provider'),
  userId: text('user_id'),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
});

export type CrmEntity = InferSelectModel<typeof crmEntities>;

/** Activity family test table */
export const activityEntities = pgTable('activity_entities', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id'),
  opportunityId: text('opportunity_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  // softDelete target for the per-family scope-guard tests (SCOPE-0, #616).
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
});

export type ActivityEntity = InferSelectModel<typeof activityEntities>;

/** Metadata family test table */
export const metadataEntities = pgTable('metadata_entities', {
  id: uuid('id').primaryKey().defaultRandom(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  fieldName: text('field_name').notNull(),
  fieldValue: text('field_value'),
  validFrom: timestamp('valid_from', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  // userTracking + softDelete targets for the per-family scope-guard tests
  // (SCOPE-0, #616). Nullable, so the family's own tests are unaffected.
  userId: text('user_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
});

/**
 * Tenant-scoped test table (TEN-1, #585 / ADR-042).
 *
 * Carries BOTH scope axes plus the soft-delete guard, so the isolation suite
 * can prove the three predicates AND together rather than replacing one
 * another. `tenantId` is `uuid` — the same type `tenant_scoped: true` emits —
 * and nullable, so the null-tenant partition is reachable.
 */
export const tenantEntities = pgTable('tenant_entities', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id'),
  userId: text('user_id'),
  name: text('name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
});

export type TenantEntity = InferSelectModel<typeof tenantEntities>;

/**
 * Tenant-scoped INTEGRATED test table (TEN-1 §5.1).
 *
 * Carries the exact indexes `tenant_scoped: true` + `external_id_tracking`
 * emits, because the property under test is a property of them:
 *
 *   - the conflict target is `(tenant_id, provider, external_id)`, so two
 *     tenants may hold the same vendor id as two rows rather than one tenant's
 *     sync UPDATING the other's row;
 *   - Postgres treats NULLs in a unique index as DISTINCT, which is what lets
 *     any number of rows have no identity (IDENT-1). A row with no TENANT would
 *     then never conflict either, so those rows have an index of their own, and
 *     a null-tenant upsert targets it. Asserted directly, not inferred.
 */
export const tenantCrmEntities = pgTable(
  'tenant_crm_entities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id'),
    externalId: text('external_id'),
    provider: text('provider'),
    userId: text('user_id'),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedAtSource: timestamp('deleted_at_source', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    index('tenant_crm_entities_tenant_id_idx').on(t.tenantId),
    uniqueIndex('uq_tenant_crm_entities_tenant_provider_external_id').on(t.tenantId, t.provider, t.externalId),
    uniqueIndex('uq_tenant_crm_entities_provider_external_id')
      .on(t.provider, t.externalId)
      .where(sql`${t.tenantId} IS NULL`),
  ],
);

export type TenantCrmEntity = InferSelectModel<typeof tenantCrmEntities>;

// ============================================================================
// CAP-3 — Actor / Communication capability test tables
// ============================================================================
//
// The shape the capability smoke's fixture generates (meeting ─roles→ contact /
// account, attendees through a junction), under `cap_` names so they cannot
// collide with the generated `contacts` table above.

export const capAccounts = pgTable('cap_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
});

export const capContacts = pgTable('cap_contacts', {
  id: uuid('id').primaryKey().defaultRandom(),
  capAccountId: uuid('cap_account_id').references(() => capAccounts.id),
  email: text('email').notNull(),
});

export const capMeetings = pgTable('cap_meetings', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id'),
  title: text('title').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  hostContactId: uuid('host_contact_id').references(() => capContacts.id),
  aboutAccountId: uuid('about_account_id').references(() => capAccounts.id),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const capMeetingContacts = pgTable(
  'cap_meeting_contacts',
  {
    capMeetingId: uuid('cap_meeting_id').notNull().references(() => capMeetings.id),
    capContactId: uuid('cap_contact_id').notNull().references(() => capContacts.id),
  },
  (t) => [primaryKey({ columns: [t.capMeetingId, t.capContactId] })],
);

// KEY-1: every kind of key a reference can have (`tests/tenant-keys.test.ts`).
export * from '@gen/modules/members/member.entity';
export * from '@gen/modules/memberships/membership.entity';
export * from '@gen/modules/customers/customer.entity';
export * from '@gen/modules/orders/order.entity';
export * from '@gen/modules/notes/note.entity';
export * from '@gen/modules/reminders/reminder.entity';
export * from '@gen/modules/phone-calls/phone-call.entity';
export * from '@gen/modules/trips/trip.entity';
export * from '@gen/modules/folders/folder.entity';
export * from '@gen/modules/papers/paper.entity';
export * from '@gen/modules/paper-sections/paper-section.entity';
export * from '@gen/modules/paper-quotes/paper-quote.entity';
export * from '@gen/modules/paper-lines/paper-line.entity';
export * from '@gen/modules/projects/project.entity';
export * from '@gen/modules/project-members/project-member.entity';
export * from '@gen/modules/project-boards/project-board.entity';
export * from '@gen/modules/project-cards/project-card.entity';
export * from '@gen/modules/badges/badge.entity';
export * from '@gen/modules/stickers/sticker.entity';
export * from '@gen/modules/clippings/clipping.entity';
export * from '@gen/modules/wish-lists/wish-list.entity';
export * from '@gen/modules/wishes/wish.entity';
export * from '@gen/modules/errands/errand.entity';
/** LINK-1: a many-role whose actor is tenant-scoped (`tenant_entities`), so its links are only the caller's. */
export const capMeetingGuests = pgTable(
  'cap_meeting_guests',
  {
    capMeetingId: uuid('cap_meeting_id').notNull().references(() => capMeetings.id),
    guestId: uuid('guest_id').notNull().references(() => tenantEntities.id),
  },
  (t) => [primaryKey({ columns: [t.capMeetingId, t.guestId] })],
);

/** LINK-1: a synced link whose tenant-scoped end also belongs to a user (`tenant_crm_entities`). */
export const crmOwnedLinks = pgTable(
  'crm_owned_links',
  {
    crmEntityId: uuid('crm_entity_id').notNull().references(() => crmEntities.id),
    ownedEntityId: uuid('owned_entity_id').notNull().references(() => tenantCrmEntities.id),
  },
  (t) => [primaryKey({ columns: [t.crmEntityId, t.ownedEntityId] })],
);
// FIELDS-1: two entities with custom fields, one of which the other's may point at, their definitions and options, and
// the tables of values.
export * from '@gen/modules/customers/customer.entity';
export * from '@gen/modules/customers/customer.custom-fields';
export * from '@gen/modules/warehouses/warehouse.entity';
export * from '@gen/modules/warehouses/warehouse.custom-fields';
export * from '@gen/modules/field-definitions/field-definition.entity';
export * from '@gen/modules/field-options/field-option.entity';
// PART-4: an owner saved with its parts in one request (`tests/create-with-parts.test.ts`).
export * from '@gen/modules/receipts/receipt.entity';
export * from '@gen/modules/receipt-lines/receipt-line.entity';
export * from '@gen/modules/receipt-lines/receipt-line.custom-fields';
export * from '@gen/modules/receipt-categories/receipt-category.entity';
// UNIQUE-1: a unique per person, with the tenant and the person each empty or not.
export * from '@gen/modules/tasks/task.entity';
export * from '@gen/modules/todos/todo.entity';
// SYNC-TX-1: an entity a sync writes, and the sync's own tables.
export * from '@gen/modules/tickets/ticket.entity';
export * from '@shared/subsystems/integration/integration-audit.schema';
// Installed with it, and `project database --apply` checks every installed subsystem's tables.
export * from '@shared/subsystems/auth/auth-oauth-state.schema';
// SYNC-TX-1: a synced entity with custom fields, and its value table.
export * from '@gen/modules/dossiers/dossier.entity';
export * from '@gen/modules/field-values/field-value.entity';
// UNIQUE-1: a unique over the live rows, and a one-to-one key beside one.
export * from '@gen/modules/bookmarks/bookmark.entity';
export * from '@gen/modules/bookmark-covers/bookmark-cover.entity';
// SYNC-DELETE-1: a synced row and what refers to it.
export * from '@gen/modules/kennels/kennel.entity';
export * from '@gen/modules/dog-kennels/dog-kennel.entity';
export * from '@gen/modules/kennel-visits/kennel-visit.entity';
export * from '@gen/modules/kennel-toys/kennel-toy.entity';
export * from '@gen/modules/kennel-leases/kennel-lease.entity';
export * from '@gen/modules/kennel-passes/kennel-pass.entity';
export * from '@gen/modules/kennel-notes/kennel-note.entity';
export * from '@gen/modules/kennel-photos/kennel-photo.entity';
export * from '@gen/modules/kennel-labels/kennel-label.entity';
export * from '@gen/modules/kennel-owners/kennel-owner.entity';
export * from '@gen/modules/kennel-bookings/kennel-booking.entity';
export * from '@gen/modules/kennel-cards/kennel-card.entity';
export * from '@gen/modules/kennel-cards/kennel-card.custom-fields';
export * from '@gen/modules/kennel-rooms/kennel-room.entity';
export * from '@gen/modules/kennel-shares/kennel-share.entity';
// SYNC-DELETE-1: the calendar guide's entity.
export * from '@gen/modules/calendar-events/calendar-event.entity';
// IMPORT-1: a user-tracked family base with a natural key.
export * from '@gen/modules/stamps/stamp.entity';
export * from '@gen/modules/ink-stamps/ink-stamp.entity';
