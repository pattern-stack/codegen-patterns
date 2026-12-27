/**
 * An app with two uses of ladders, over the stand-in tables: hiring pipelines (`sequential`, each application on its own
 * pipeline's ladder) and ladders everyone is on (`independent`: a loyalty program for customers, a shared gate for
 * applications). Its subject registry is written by hand, as LADDER-2 will generate it.
 */
import { sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { z } from 'zod';

import { withRequester } from '../../../runtime/base-classes/tenant-context';
import {
  createLadders,
  fieldKind,
  tierKind,
  type ConditionInput,
  type ConditionKind,
  type DefinitionInput,
  type LeafCondition,
  type OnLadder,
  type SubjectRegistry,
} from '../../../runtime/subsystems/ladders/core';
import type { SubjectFieldType } from '../../../runtime/subsystems/ladders/names';
import type { DrizzleClient, DrizzleTx } from '../../../runtime/types/drizzle';
import { scaffoldDatabaseUrl } from '../harness-env';
import { ladderDdl, ladderTables, versionTree, type TenantColumn } from './tables';
import { VersionOperations } from './versions';

export const [NORTH, SOUTH] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'] as const;

const FIELDS: Readonly<Record<string, Readonly<Record<string, SubjectFieldType>>>> = {
  application: { reviewed: 'boolean', score: 'integer', city: 'string', starts_on: 'date', pipeline_id: 'uuid' },
  customer: { points: 'decimal', tags: 'string_array' },
};
const TABLES: Readonly<Record<string, string>> = { application: 'applications', customer: 'customers' };

type Row = Record<string, unknown>;
const array = (values: readonly unknown[], type = 'uuid'): SQL => sql`${sql.param(values)}::${sql.raw(type)}[]`;

/** The app's own kind: at least so many badges. It counts rows of its own table. */
interface BadgeCondition extends LeafCondition {
  readonly badges: number;
}

export type LadderApp = Awaited<ReturnType<typeof ladderApp>>;

export async function ladderApp(tenantColumn: TenantColumn, { pageSize = 500 } = {}) {
  const schema = `ladders_${tenantColumn ?? 'untenanted'}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new Pool({ connectionString: scaffoldDatabaseUrl(), max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: scaffoldDatabaseUrl(), options: `-c search_path=${schema} -c lock_timeout=20s -c idle_in_transaction_session_timeout=25s`, max: 12 });
  const db = drizzle({ client: pool }) as unknown as DrizzleClient;
  const T = tenantColumn;
  const t = T ? `${T} uuid NOT NULL,` : '';
  await pool.query(ladderDdl(tenantColumn));
  await pool.query(`
    CREATE TABLE pipelines (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${t} ladder_id uuid NOT NULL UNIQUE);
    CREATE TABLE programs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${t} ladder_id uuid NOT NULL UNIQUE, subject_type text NOT NULL);
    CREATE TABLE applications (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${t} pipeline_id uuid, reviewed boolean, score integer, city text, starts_on date);
    CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ${t} points numeric, tags text[]);
    CREATE TABLE badges (subject_id uuid NOT NULL);
    CREATE INDEX ON applications (pipeline_id);`);

  const tables = ladderTables(tenantColumn);
  let tenant: string = NORTH;
  /** `AND a.tenant_id = …`, or nothing. */
  const mine = (alias: string) => (T ? sql` AND ${sql.identifier(alias)}.${sql.identifier(T)} = ${current()}::uuid` : sql``);
  const current = () => tenant;
  const rowsOf = async <R = Row>(on: DrizzleTx, statement: SQL) => (await on.execute(statement)).rows as R[];

  const registry: SubjectRegistry = {
    subjectTypes: Object.keys(TABLES),
    subjectsOn: async (ladderId, after, limit, tx) => {
      const past = after === null ? sql`` : sql` AND s.id > ${after}::uuid`;
      const rows = await rowsOf<{ id: string }>(tx, sql`
        SELECT s.id FROM applications s JOIN pipelines p ON p.id = s.pipeline_id WHERE p.ladder_id = ${ladderId}::uuid${past}${mine('s')}
        UNION SELECT s.id FROM applications s, programs p WHERE p.ladder_id = ${ladderId}::uuid AND p.subject_type = 'application'${past}${mine('s')}${mine('p')}
        UNION SELECT s.id FROM customers s, programs p WHERE p.ladder_id = ${ladderId}::uuid AND p.subject_type = 'customer'${past}${mine('s')}${mine('p')}
        ORDER BY id LIMIT ${limit}`);
      return rows.map(({ id }) => id);
    },
    laddersOf: async (subjectType, ids, tx) => {
      const table = sql.identifier(TABLES[subjectType] as string);
      const rows = await rowsOf<{ id: string } & OnLadder>(tx, sql`
        SELECT s.id, p.ladder_id AS "ladderId", false AS "byOwner" FROM ${table} s, programs p WHERE s.id = ANY(${array(ids)}) AND p.subject_type = ${subjectType}${mine('s')}${mine('p')}
        ${subjectType === 'application' ? sql`UNION ALL SELECT s.id, p.ladder_id, true FROM applications s JOIN pipelines p ON p.id = s.pipeline_id WHERE s.id = ANY(${array(ids)})${mine('s')}` : sql``}`);
      const on = new Map<string, OnLadder[]>();
      for (const { id, ladderId, byOwner } of rows) on.set(id, [...(on.get(id) ?? []), { ladderId, byOwner }]);
      return on;
    },
    lockExisting: async (subjectType, ids, tx) => {
      const rows = await rowsOf<{ id: string }>(tx, sql`
        SELECT s.id FROM ${sql.identifier(TABLES[subjectType] as string)} s WHERE s.id = ANY(${array(ids)})${mine('s')} ORDER BY s.id FOR NO KEY UPDATE`);
      return new Set(rows.map(({ id }) => id));
    },
    fields: async (subjectType, ids, names, tx) => {
      const columns = sql.join(names.map((name) => sql`s.${sql.identifier(name)}`), sql`, `);
      const rows = await rowsOf<Row & { id: string }>(tx, sql`SELECT s.id, ${columns} FROM ${sql.identifier(TABLES[subjectType] as string)} s WHERE s.id = ANY(${array(ids)})${mine('s')}`);
      return new Map(rows.map((row) => [row.id, row]));
    },
    fieldTypes: (subjectType) => new Map(Object.entries(FIELDS[subjectType] ?? {})),
  };

  const badgeInput = z.strictObject({ badges: z.number().int().min(1) });
  const badgeKind: ConditionKind<BadgeCondition, z.infer<typeof badgeInput>> = {
    table: tables.badge_conditions,
    input: badgeInput,
    toRow: ({ badges }) => ({ badges }),
    toInput: ({ badges }) => ({ badges }),
    read: async (rows, subjectIds, { tx }) => {
      const counts = await rowsOf<{ id: string; badges: number }>(tx, sql`SELECT b.subject_id AS id, count(*)::int AS badges FROM badges b WHERE b.subject_id = ANY(${array(subjectIds)}) GROUP BY 1`);
      return new Map(rows.map((row) => [row.id, new Map(counts.map(({ id, badges }) => [id, { reading: badges >= row.badges ? 'met' : 'unmet' } as const]))]));
    },
  };

  /** What a test does in the middle of an operation: hold it there, or fail it. */
  const during: { goLive?: () => Promise<void>; freeze?: () => Promise<void>; subjectsOn?: (ladderId: string) => Promise<void>; afterSubjectsOn?: () => Promise<void>; evaluate?: () => Promise<void> } = {};
  const versionOperations = new VersionOperations<{ id: string; liveFrom: Date | null; liveUntil: Date | null }>(db, versionTree(tables), (where) =>
    T ? sql`${where} AND ${sql.identifier('ladder_versions')}.${sql.identifier(T)} = ${current()}::uuid` : where,
  );
  const ladders = createLadders({
    db,
    tables,
    kinds: { field: fieldKind(tables.ladder_field_conditions), tier: tierKind(tables.ladder_tier_conditions), badge: badgeKind },
    registry: {
      ...registry,
      subjectsOn: async (ladderId, ...rest) => {
        await during.subjectsOn?.(ladderId);
        const ids = await registry.subjectsOn(ladderId, ...rest);
        await during.afterSubjectsOn?.();
        return ids;
      },
      lockExisting: async (...asked) => {
        const existing = await registry.lockExisting(...asked);
        await during.evaluate?.();
        return existing;
      },
    },
    versions: {
      lockDraft: (id, tx) => versionOperations.lockDraft(id, tx),
      draftFrom: (id, tx) => versionOperations.draftFrom(id, tx),
      withdraw: (id, tx) => versionOperations.withdraw(id, tx),
      retire: (id, tx) => versionOperations.retire(id, tx),
      freeze: async (id, tx) => {
        const frozen = await versionOperations.freeze(id, tx);
        await during.freeze?.();
        return frozen;
      },
      goLive: async (id, tx) => {
        const swapped = await versionOperations.goLive(id, tx);
        await during.goLive?.();
        return swapped;
      },
    },
    tenantColumn,
    pageSize,
  });

  const run = <T>(statement: SQL, on: DrizzleTx = db) => rowsOf<T>(on, statement);
  const insert = async (table: string, row: Row, on: DrizzleTx = db): Promise<string> => {
    const all = Object.entries({ ...(T ? { [T]: tenant } : {}), ...row });
    const names = sql.join(all.map(([name]) => sql.identifier(name)), sql`, `);
    const values = sql.join(all.map(([, value]) => sql`${sql.param(value)}`), sql`, `);
    const [written] = await run<{ id: string }>(sql`INSERT INTO ${sql.identifier(table)} (${names}) VALUES (${values}) RETURNING *`, on);
    return (written as { id: string }).id;
  };

  return {
    db,
    pool,
    schema,
    ladders,
    during,
    tables,
    registry,
    versionOperations,
    run,
    insert,
    /** Everything in `work` is done for that tenant. */
    as: <R>(tenantId: string, work: () => Promise<R>): Promise<R> => {
      const before = tenant;
      tenant = tenantId;
      return withRequester({ tenantId, scope: 'superuser' }, work).finally(() => {
        tenant = before;
      });
    },
    /** A ladder with its owner: a pipeline, or a program everyone of that type is on. */
    owned: async (mode: 'sequential' | 'independent', subjectType: string, tiers: DefinitionInput['tiers'] | null, { through = false } = {}) => {
      const { ladderId } = await ladders.create({ mode, subjectType });
      const ownerId = await insert(through ? 'pipelines' : 'programs', { ladder_id: ladderId, ...(through ? {} : { subject_type: subjectType }) });
      if (tiers === null) return { ladderId, ownerId, tiers: {} as Record<string, string>, versionId: '' };
      await ladders.draft(ladderId);
      const saved = await ladders.save(ladderId, { tiers });
      await ladders.publish(ladderId);
      return { ladderId, ownerId, tiers: Object.fromEntries(saved.tiers.map(({ id, name }) => [name, id])), versionId: saved.versionId };
    },
    insertBadges: (subjectId: string, count: number) => run(sql`INSERT INTO badges SELECT ${subjectId}::uuid FROM generate_series(1, ${count}::int)`),
    update: (table: string, id: string, row: Row, on: DrizzleTx = db) =>
      run(sql`UPDATE ${sql.identifier(table)} SET ${sql.join(Object.entries(row).map(([name, value]) => sql`${sql.identifier(name)} = ${sql.param(value)}`), sql`, `)} WHERE id = ${id}::uuid`, on),
    /** The name of the tier a subject stands on, as its membership says and as the live version calls it. */
    standsAt: async (ladderId: string, subjectId: string, on: DrizzleTx = db): Promise<string | null> => {
      const [row] = await run<{ name: string }>(
        sql`SELECT coalesce(t.name, 'a tier the live version lacks') AS name FROM ladder_memberships m
            LEFT JOIN ladder_versions v ON v.ladder_id = m.ladder_id AND v.live_from IS NOT NULL AND v.live_until IS NULL
            LEFT JOIN ladder_version_tiers t ON t.version_id = v.id AND t.tier_id = m.tier_id
            WHERE m.ladder_id = ${ladderId}::uuid AND m.subject_id = ${subjectId}::uuid`,
        on,
      );
      return row?.name ?? null;
    },
    /** Its moves on a ladder: `1 enter Screening (owner)`. */
    history: async (ladderId: string, subjectId: string): Promise<string[]> => {
      const rows = await run<{ line: string }>(sql`
        SELECT e.number || ' ' || e.move || ' ' ||
          coalesce((SELECT t.name FROM ladder_version_tiers t WHERE t.tier_id = coalesce(e.to_tier_id, e.from_tier_id) ORDER BY (t.version_id = e.version_id) DESC LIMIT 1), '?') ||
          coalesce((SELECT ' (' || string_agg(c.because || coalesce(' ' || c.reading::text, ''), ', ' ORDER BY c.because, c.reading) || ')' FROM ladder_membership_event_causes c WHERE c.event_id = e.id), '') AS line
        FROM ladder_membership_events e WHERE e.ladder_id = ${ladderId}::uuid AND e.subject_id = ${subjectId}::uuid ORDER BY e.number`);
      return rows.map(({ line }) => line);
    },
    /** What must hold after anything at all. Every list is empty when it does. */
    unsound: async () => {
      const [report] = await run<Record<string, unknown[]>>(sql`
        WITH latest AS (SELECT DISTINCT ON (ladder_id, subject_id) * FROM ladder_membership_events ORDER BY ladder_id, subject_id, number DESC),
          subjects AS (SELECT id FROM applications UNION ALL SELECT id FROM customers),
          live AS (SELECT v.ladder_id, t.tier_id FROM ladder_versions v JOIN ladder_version_tiers t ON t.version_id = v.id WHERE v.live_from IS NOT NULL AND v.live_until IS NULL)
        SELECT
          (SELECT coalesce(json_agg(m), '[]') FROM ladder_memberships m WHERE NOT EXISTS (SELECT 1 FROM latest l WHERE l.id = m.event_id)) AS "a membership that is not its subject's latest event",
          (SELECT coalesce(json_agg(l), '[]') FROM latest l WHERE (l.move = 'exit') = EXISTS (SELECT 1 FROM ladder_memberships m WHERE m.event_id = l.id)) AS "a latest event and its membership that disagree",
          (SELECT coalesce(json_agg(m), '[]') FROM ladder_memberships m WHERE NOT EXISTS (SELECT 1 FROM live l WHERE l.ladder_id = m.ladder_id AND l.tier_id = m.tier_id)) AS "a membership on a tier the live version lacks",
          (SELECT coalesce(json_agg(e), '[]') FROM ladder_membership_events e JOIN ladder_versions v ON v.id = e.version_id
            WHERE v.live_from IS NULL OR e.occurred_at < v.live_from OR e.occurred_at > coalesce(v.live_until, 'infinity')) AS "an event written while its version was not live",
          (SELECT coalesce(json_agg(e), '[]') FROM ladder_membership_events e JOIN ladder_membership_events n ON n.ladder_id = e.ladder_id AND n.subject_id = e.subject_id AND n.number = e.number + 1
            WHERE n.from_tier_id IS DISTINCT FROM e.to_tier_id OR n.occurred_at < e.occurred_at) AS "an event that does not follow from the one before",
          (SELECT coalesce(json_agg(a), '[]') FROM applications a JOIN pipelines p ON p.id = a.pipeline_id JOIN ladders l ON l.id = p.ladder_id AND l.mode = 'sequential'
            WHERE EXISTS (SELECT 1 FROM live v WHERE v.ladder_id = l.id) AND NOT EXISTS (SELECT 1 FROM ladder_memberships m WHERE m.ladder_id = l.id AND m.subject_id = a.id)) AS "someone on a pipeline that is live who stands nowhere",
          (SELECT coalesce(json_agg(e), '[]') FROM ladder_membership_events e WHERE e.subject_id NOT IN (SELECT id FROM subjects)) AS "an event of a subject that is gone"`);
      return Object.fromEntries(Object.entries(report as Record<string, unknown[]>).filter(([, found]) => found.length > 0));
    },
    close: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/** One of the subject's fields against a value. */
export const field = (name: string, operator: string, value?: string | number | boolean): ConditionInput => ({
  kind: 'field',
  field: name,
  operator,
  ...(value === undefined ? {} : { value }),
});
export const asks = (tier: string, question: 'conditions_hold' | 'stands_there_or_above' = 'conditions_hold'): ConditionInput => ({ kind: 'tier', tier, asks: question });
