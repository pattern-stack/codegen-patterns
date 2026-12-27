/**
 * STAND-IN for the generated ladder tables: what `entity new` will print for LADDER-1's YAML once KEY-1, DDL-1 and
 * VERSION-1 are merged under this branch, written by hand. The constraints are the point: every key that holds a row
 * inside its ladder and its tenant, every check, and the partial uniques of a version. It goes when the generated
 * tables take its place.
 *
 * The three projects a ladder can be in: a `tenant_id`, a `workspace_id`, and no tenant column at all.
 */
import { boolean, date, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

import type { VersionTree } from './versions';

export type TenantColumn = 'tenant_id' | 'workspace_id' | null;

const PROPERTY = { tenant_id: 'tenantId', workspace_id: 'workspaceId' } as const;

/** The Drizzle tables, by their export names. */
export function ladderTables(tenantColumn: TenantColumn) {
  const tenant = (tenantColumn ? { [PROPERTY[tenantColumn]]: uuid(tenantColumn).notNull() } : {}) as Record<string, never>;
  const id = () => uuid('id').primaryKey().default(sql`gen_random_uuid()`);
  const node = <K extends string>(as: K) => ({ id: uuid('id').primaryKey(), kind: text('kind', { enum: [as] }).notNull().default(as as never), ...tenant });
  const ladders = pgTable('ladders', { id: id(), ...tenant, mode: text('mode').notNull(), subjectType: text('subject_type').notNull() });
  const ladder_tiers = pgTable('ladder_tiers', { id: id(), ...tenant, ladderId: uuid('ladder_id').notNull() });
  const ladder_versions = pgTable('ladder_versions', {
    id: id(),
    ...tenant,
    ladderId: uuid('ladder_id').notNull(),
    number: integer('number'),
    label: text('label'),
    frozenAt: timestamp('frozen_at', { withTimezone: true }),
    liveFrom: timestamp('live_from', { withTimezone: true }),
    liveUntil: timestamp('live_until', { withTimezone: true }),
    description: text('description'),
  });
  const ladder_version_tiers = pgTable('ladder_version_tiers', {
    id: id(),
    ...tenant,
    ladderId: uuid('ladder_id').notNull(),
    versionId: uuid('version_id').notNull(),
    tierId: uuid('tier_id').notNull(),
    rank: integer('rank').notNull(),
    name: text('name').notNull(),
  });
  const ladder_version_tier_nodes = pgTable('ladder_version_tier_nodes', {
    id: id(),
    ...tenant,
    versionTierId: uuid('version_tier_id').notNull(),
    parentId: uuid('parent_id'),
    kind: text('kind').notNull(),
    position: integer('position').notNull(),
  });
  const ladder_at_least_groups = pgTable('ladder_at_least_groups', { ...node('at_least'), count: integer('count').notNull() });
  const ladder_field_conditions = pgTable('ladder_field_conditions', {
    ...node('field'),
    field: text('field').notNull(),
    operator: text('operator').notNull(),
    textValue: text('text_value'),
    numberValue: numeric('number_value'),
    booleanValue: boolean('boolean_value'),
    dateValue: date('date_value', { mode: 'date' }),
    timeValue: timestamp('time_value', { withTimezone: true, mode: 'date' }),
  });
  const ladder_tier_conditions = pgTable('ladder_tier_conditions', { ...node('tier'), asks: text('asks').notNull(), tierId: uuid('tier_id').notNull() });
  /** An app's own kind, added by one file: how many badges a subject has. */
  const badge_conditions = pgTable('badge_conditions', { ...node('badge'), badges: integer('badges').notNull() });
  const named = (name: string) => pgTable(name, { id: id() });
  return {
    ladders,
    ladder_tiers,
    ladder_versions,
    ladder_version_tiers,
    ladder_version_tier_nodes,
    ladder_at_least_groups,
    ladder_field_conditions,
    ladder_tier_conditions,
    badge_conditions,
    ladder_next_memberships: named('ladder_next_memberships'),
    ladder_memberships: named('ladder_memberships'),
    ladder_membership_events: named('ladder_membership_events'),
    ladder_membership_event_causes: named('ladder_membership_event_causes'),
  };
}

/** What `relations.ts` will print as `LADDER_VERSIONS_TREE`. */
export function versionTree(t: ReturnType<typeof ladderTables>): VersionTree {
  const child = (entity: string, table: VersionTree['table']) => ({ entity, table, key: 'id', of: t.ladder_version_tier_nodes, timestamps: false });
  return {
    entity: 'ladder_version',
    table: t.ladder_versions,
    timestamps: false,
    owner: { entity: 'ladder', table: t.ladders, key: 'ladderId' },
    parts: [
      { entity: 'ladder_version_tier', table: t.ladder_version_tiers, key: 'versionId', of: t.ladder_versions, timestamps: false },
      { entity: 'ladder_version_tier_node', table: t.ladder_version_tier_nodes, key: 'versionTierId', of: t.ladder_version_tiers, timestamps: false },
      child('ladder_at_least_group', t.ladder_at_least_groups),
      child('ladder_field_condition', t.ladder_field_conditions),
      child('ladder_tier_condition', t.ladder_tier_conditions),
      child('badge_condition', t.badge_conditions),
    ],
  };
}

/** The same tables in SQL, with their constraints and indexes. */
export function ladderDdl(tenantColumn: TenantColumn): string {
  const T = tenantColumn;
  const column = T ? `${T} uuid NOT NULL,` : '';
  /** A key held to the tenant: the reference, what it is matched on, then the tenant. */
  const key = (name: string, local: string, table: string, target: string, onDelete: string) =>
    `CONSTRAINT ${name} FOREIGN KEY (${local}${T ? `, ${T}` : ''}) REFERENCES ${table} (${target}${T ? `, ${T}` : ''}) ON DELETE ${onDelete}`;
  const unique = (...columns: string[]) => `UNIQUE (${columns.join(', ')}${T ? `, ${T}` : ''})`;
  /** A unique of the YAML: per tenant. */
  const each = (name: string, columns: string) => `CONSTRAINT ${name} UNIQUE (${T ? `${T}, ` : ''}${columns})`;
  const kind = (table: string, as: string, columns: string) => `
    CREATE TABLE ${table} (id uuid PRIMARY KEY, kind text NOT NULL DEFAULT '${as}' CHECK (kind = '${as}'), ${column} ${columns},
      CONSTRAINT ${table}_kind_fk FOREIGN KEY (id, kind) REFERENCES ladder_version_tier_nodes (id, kind) ON DELETE CASCADE
      ${T ? `, ${key(`${table}_tenant_fk`, 'id', 'ladder_version_tier_nodes', 'id', 'CASCADE')}` : ''});`;
  return `
    CREATE TYPE ladder_membership_event_move AS ENUM ('enter', 'advance', 'regress', 'exit');
    CREATE TYPE ladder_membership_event_cause_because AS ENUM ('condition', 'version', 'owner');
    CREATE TYPE ladder_membership_event_cause_reading AS ENUM ('met', 'unmet', 'refuted');
    CREATE TABLE ladders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} mode text NOT NULL CHECK (mode IN ('independent', 'sequential')), subject_type text NOT NULL, ${T ? unique('id') : 'UNIQUE (id)'});
    CREATE TABLE ladder_tiers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL,
      ${unique('id', 'ladder_id')}, ${T ? `${unique('id')},` : ''} ${key('ladder_tiers_ladder_fk', 'ladder_id', 'ladders', 'id', 'CASCADE')});
    CREATE TABLE ladder_versions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL, number integer, label text,
      frozen_at timestamptz, live_from timestamptz, live_until timestamptz, description text,
      ${unique('id', 'ladder_id')}, UNIQUE (ladder_id, number), ${key('ladder_versions_ladder_fk', 'ladder_id', 'ladders', 'id', 'CASCADE')},
      CHECK ((number IS NULL) = (frozen_at IS NULL)), CHECK (live_from IS NULL OR frozen_at IS NOT NULL), CHECK (live_until IS NULL OR (live_from IS NOT NULL AND live_until >= live_from)));
    CREATE UNIQUE INDEX ladder_versions_one_draft_uniq ON ladder_versions (ladder_id) WHERE frozen_at IS NULL;
    CREATE UNIQUE INDEX ladder_versions_one_waiting_uniq ON ladder_versions (ladder_id) WHERE frozen_at IS NOT NULL AND live_from IS NULL;
    CREATE UNIQUE INDEX ladder_versions_one_live_uniq ON ladder_versions (ladder_id) WHERE live_from IS NOT NULL AND live_until IS NULL;
    CREATE TABLE ladder_version_tiers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL, version_id uuid NOT NULL, tier_id uuid NOT NULL,
      rank integer NOT NULL CHECK (rank >= 1), name text NOT NULL, ${T ? `${unique('id')},` : ''}
      ${each('ladder_version_tiers_rank_uniq', 'version_id, rank')}, ${each('ladder_version_tiers_tier_uniq', 'version_id, tier_id')},
      ${key('ladder_version_tiers_version_fk', 'version_id, ladder_id', 'ladder_versions', 'id, ladder_id', 'CASCADE')},
      ${key('ladder_version_tiers_tier_fk', 'tier_id, ladder_id', 'ladder_tiers', 'id, ladder_id', 'CASCADE')});
    CREATE TABLE ladder_version_tier_nodes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} version_tier_id uuid NOT NULL, parent_id uuid, kind text NOT NULL,
      position integer NOT NULL CHECK (position >= 1), UNIQUE (id, kind), ${T ? `${unique('id')},` : ''} ${unique('id', 'version_tier_id')},
      ${each('ladder_nodes_position_uniq', 'version_tier_id, parent_id, position')},
      ${key('ladder_version_tier_nodes_version_tier_fk', 'version_tier_id', 'ladder_version_tiers', 'id', 'CASCADE')},
      ${key('ladder_version_tier_nodes_parent_fk', 'parent_id, version_tier_id', 'ladder_version_tier_nodes', 'id, version_tier_id', 'CASCADE')});
    CREATE UNIQUE INDEX ladder_nodes_one_root_uniq ON ladder_version_tier_nodes (version_tier_id) WHERE parent_id IS NULL;
    ${kind('ladder_at_least_groups', 'at_least', 'count integer NOT NULL CHECK (count >= 1)')}
    ${kind(
      'ladder_field_conditions',
      'field',
      `field text NOT NULL, operator text NOT NULL, text_value text, number_value numeric, boolean_value boolean, date_value date, time_value timestamptz,
       CONSTRAINT ladder_field_conditions_one_value CHECK (num_nonnulls(text_value, number_value, boolean_value, date_value, time_value) = CASE WHEN operator IN ('is_set', 'is_empty') THEN 0 ELSE 1 END)`,
    )}
    ${kind('ladder_tier_conditions', 'tier', `asks text NOT NULL, tier_id uuid NOT NULL, ${key('ladder_tier_conditions_tier_fk', 'tier_id', 'ladder_tiers', 'id', 'RESTRICT')}`)}
    ${kind('badge_conditions', 'badge', 'badges integer NOT NULL')}
    CREATE TABLE ladder_next_memberships (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL, subject_id uuid NOT NULL, version_id uuid NOT NULL, tier_id uuid,
      ${each('ladder_next_memberships_subject_uniq', 'version_id, subject_id')},
      ${key('ladder_next_memberships_ladder_fk', 'ladder_id', 'ladders', 'id', 'CASCADE')},
      ${key('ladder_next_memberships_version_fk', 'version_id, ladder_id', 'ladder_versions', 'id, ladder_id', 'CASCADE')},
      ${key('ladder_next_memberships_tier_fk', 'tier_id, ladder_id', 'ladder_tiers', 'id, ladder_id', 'CASCADE')});
    CREATE TABLE ladder_membership_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL, subject_id uuid NOT NULL, number integer NOT NULL CHECK (number >= 1),
      version_id uuid NOT NULL, move ladder_membership_event_move NOT NULL, from_tier_id uuid, to_tier_id uuid, occurred_at timestamptz NOT NULL,
      ${each('ladder_events_number_uniq', 'ladder_id, subject_id, number')}, ${T ? `${unique('id')},` : ''} ${unique('id', 'ladder_id', 'subject_id', 'to_tier_id')},
      ${key('ladder_membership_events_ladder_fk', 'ladder_id', 'ladders', 'id', 'CASCADE')},
      ${key('ladder_membership_events_version_fk', 'version_id, ladder_id', 'ladder_versions', 'id, ladder_id', 'CASCADE')},
      ${key('ladder_membership_events_from_tier_fk', 'from_tier_id, ladder_id', 'ladder_tiers', 'id, ladder_id', 'CASCADE')},
      ${key('ladder_membership_events_to_tier_fk', 'to_tier_id, ladder_id', 'ladder_tiers', 'id, ladder_id', 'CASCADE')},
      CONSTRAINT ladder_events_ends_fit_the_move CHECK ((move = 'enter') = (from_tier_id IS NULL) AND (move = 'exit') = (to_tier_id IS NULL)),
      CONSTRAINT ladder_events_moves_somewhere CHECK (from_tier_id <> to_tier_id));
    CREATE TABLE ladder_memberships (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} ladder_id uuid NOT NULL, subject_id uuid NOT NULL, tier_id uuid NOT NULL, event_id uuid NOT NULL,
      ${each('ladder_memberships_subject_uniq', 'ladder_id, subject_id')},
      ${key('ladder_memberships_ladder_fk', 'ladder_id', 'ladders', 'id', 'CASCADE')},
      ${key('ladder_memberships_tier_fk', 'tier_id, ladder_id', 'ladder_tiers', 'id, ladder_id', 'CASCADE')},
      ${key('ladder_memberships_event_fk', 'event_id, ladder_id, subject_id, tier_id', 'ladder_membership_events', 'id, ladder_id, subject_id, to_tier_id', 'CASCADE')});
    CREATE TABLE ladder_membership_event_causes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${column} event_id uuid NOT NULL, because ladder_membership_event_cause_because NOT NULL,
      node_id uuid, reading ladder_membership_event_cause_reading, source_type text, source_id uuid,
      ${key('ladder_membership_event_causes_event_fk', 'event_id', 'ladder_membership_events', 'id', 'CASCADE')},
      ${key('ladder_membership_event_causes_node_fk', 'node_id', 'ladder_version_tier_nodes', 'id', 'CASCADE')},
      CONSTRAINT ladder_causes_condition_is_whole CHECK ((because = 'condition') = (node_id IS NOT NULL) AND (node_id IS NULL) = (reading IS NULL)),
      CONSTRAINT ladder_causes_source_is_whole CHECK ((source_type IS NULL) = (source_id IS NULL) AND (source_id IS NULL OR node_id IS NOT NULL)));
    ${[
      ['ladder_version_tiers', 'version_id'],
      ['ladder_version_tier_nodes', 'version_tier_id'],
      ['ladder_tier_conditions', 'tier_id'],
      ['ladder_next_memberships', 'ladder_id'],
      ['ladder_next_memberships', 'subject_id'],
      ['ladder_memberships', 'subject_id'],
      ['ladder_memberships', 'tier_id'],
      ['ladder_memberships', 'event_id'],
      ['ladder_membership_events', 'subject_id'],
      ['ladder_membership_events', 'version_id'],
      ['ladder_membership_event_causes', 'event_id'],
      ['ladder_membership_event_causes', 'node_id'],
    ]
      .map(([table, on]) => `CREATE INDEX ON ${table} (${T ? `${T}, ` : ''}${on});`)
      .join('\n    ')}`;
}
