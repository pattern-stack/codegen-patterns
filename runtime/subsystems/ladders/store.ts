/**
 * Every statement of the ladder engine (LADDER-1), over the generated tables. One is made per transaction.
 *
 * Rows go in as arrays, one parameter a column, so a page is a few statements however many subjects it has. Every
 * statement names the tenant when the project has one.
 */
import { getColumns, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { BadRequestError } from '../../errors';
import type { DrizzleTx } from '../../types/drizzle';
import { isGroup, type Condition, type LeafCondition, type VersionTier } from './conditions';
import type { ConditionKinds, SourceRow } from './condition-kinds';
import type { TierToKeep } from './definition';
import type { MembershipEvent, TierOrder } from './gates';
import type { LadderModeName, Move } from './names';
import type { Placement } from './place';

/** The generated tables, by the names the schema exports them under. */
export interface LadderTables {
  readonly ladders: PgTable;
  readonly ladder_tiers: PgTable;
  readonly ladder_versions: PgTable;
  readonly ladder_version_tiers: PgTable;
  readonly ladder_version_tier_nodes: PgTable;
  readonly ladder_at_least_groups: PgTable;
  readonly ladder_next_memberships: PgTable;
  readonly ladder_memberships: PgTable;
  readonly ladder_membership_events: PgTable;
  readonly ladder_membership_event_causes: PgTable;
}

/** The project's tenant column and the tenant this work is for; `null` in a project with no tenants. */
export type Tenant = { readonly column: string; readonly id: string } | null;

export interface LadderRow {
  readonly id: string;
  readonly mode: LadderModeName;
  readonly subjectType: string;
}

export type VersionState = 'draft' | 'waiting' | 'live' | 'past';
export interface VersionRow extends TierOrder {
  readonly ladderId: string;
  readonly number: number | null;
  readonly state: VersionState;
  readonly description: string | null;
  /** When it was frozen, as text: two freezes of one version differ here and in nothing else. */
  readonly frozenAt: string | null;
}

/** A version's tiers, lowest first, each with its conditions and the name it has there. */
export type VersionTree = readonly (VersionTier & { readonly name: string })[];

const id = (name: string) => sql.identifier(name);
/** An array as one parameter; without this Drizzle spells it out as a list. */
const array = (values: readonly unknown[], type: string): SQL => sql`${sql.param(values)}::${sql.raw(type)}[]`;

export class LadderStore {
  constructor(
    private readonly tx: DrizzleTx,
    private readonly t: LadderTables,
    private readonly tenant: Tenant,
  ) {}

  // ── The tenant, in each place a statement names it ─────────────────────────

  /** `AND m.tenant_id = …` */
  private ofTenant(alias: string): SQL {
    return this.tenant ? sql` AND ${id(alias)}.${id(this.tenant.column)} = ${this.tenant.id}::uuid` : sql``;
  }
  private get tenantColumn(): SQL {
    return this.tenant ? sql`${id(this.tenant.column)}, ` : sql``;
  }
  private get tenantValue(): SQL {
    return this.tenant ? sql`${this.tenant.id}::uuid, ` : sql``;
  }
  private async rows<T>(statement: SQL): Promise<T[]> {
    return (await this.tx.execute<Record<string, unknown>>(statement)).rows as T[];
  }

  // ── Ladders ────────────────────────────────────────────────────────────────

  /**
   * The ladders of those ids, locked in id order: `SHARE` keeps a freeze and a swap out and lets other evaluations by;
   * `NO KEY UPDATE` is the swap's, alone but for rows that refer to the ladder.
   */
  async ladders(ladderIds: readonly string[], lock: 'SHARE' | 'NO KEY UPDATE' | 'UPDATE' | null): Promise<LadderRow[]> {
    return this.rows<LadderRow>(sql`
      SELECT l.id, l.mode, l.subject_type AS "subjectType" FROM ${this.t.ladders} l WHERE l.id = ANY(${array(ladderIds, 'uuid')})${this.ofTenant('l')}
      ORDER BY l.id ${sql.raw(lock ? `FOR ${lock}` : '')}`);
  }

  /** A caller's transaction with an older snapshot would place a subject by a version that is no longer live, or miss what it should forget. */
  async refuseOldSnapshots(): Promise<void> {
    const [row] = await this.rows<{ isolation: string }>(sql`SELECT current_setting('transaction_isolation') AS isolation`);
    if (row?.isolation === 'read committed') return;
    throw new BadRequestError(`a ladder can't be worked on in a '${row?.isolation}' transaction, which may see a version that is no longer live: use read committed`, {
      code: 'ladder_isolation',
    });
  }

  async createLadder(mode: LadderModeName, subjectType: string): Promise<string> {
    const [row] = await this.rows<{ id: string }>(sql`
      INSERT INTO ${this.t.ladders} (${this.tenantColumn}mode, subject_type) VALUES (${this.tenantValue}${mode}, ${subjectType}) RETURNING id`);
    return (row as { id: string }).id;
  }

  async deleteLadders(ladderIds: readonly string[]): Promise<void> {
    const ids = array(ladderIds, 'uuid');
    // Their own conditions first: one of them may read a tier of another, or an old version of itself.
    await this.tx.execute(sql`
      DELETE FROM ${this.t.ladder_version_tier_nodes} n USING ${this.t.ladder_version_tiers} t
      WHERE n.version_tier_id = t.id AND t.ladder_id = ANY(${ids})${this.ofTenant('t')}`);
    await this.tx.execute(sql`DELETE FROM ${this.t.ladders} l WHERE l.id = ANY(${ids})${this.ofTenant('l')}`);
  }

  /** One freeze at a time in a tenant, so that two that would close a loop between them can't miss each other. */
  async lockFreezes(): Promise<void> {
    await this.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ladders:${this.tenant?.id ?? ''}`}, 0))`);
  }

  async subjectTypes(): Promise<string[]> {
    return (await this.rows<{ type: string }>(sql`SELECT DISTINCT l.subject_type AS type FROM ${this.t.ladders} l WHERE true${this.ofTenant('l')}`)).map(({ type }) => type);
  }

  /** The ladder each of those tiers is on. */
  async laddersOfTiers(tierIds: readonly string[]): Promise<Map<string, string>> {
    if (tierIds.length === 0) return new Map();
    const rows = await this.rows<{ id: string; ladderId: string }>(sql`
      SELECT t.id, t.ladder_id AS "ladderId" FROM ${this.t.ladder_tiers} t WHERE t.id = ANY(${array(tierIds, 'uuid')})${this.ofTenant('t')}`);
    return new Map(rows.map((row) => [row.id, row.ladderId]));
  }

  async tiersOf(ladderId: string): Promise<Set<string>> {
    const rows = await this.rows<{ id: string }>(sql`SELECT t.id FROM ${this.t.ladder_tiers} t WHERE t.ladder_id = ${ladderId}::uuid${this.ofTenant('t')}`);
    return new Set(rows.map((row) => row.id));
  }

  // ── Versions and their conditions ──────────────────────────────────────────

  /** By ladder or by their own ids, oldest first; a draft, which has no number, last. */
  async versions(where: { readonly ladderIds: readonly string[] } | { readonly versionIds: readonly string[] }): Promise<VersionRow[]> {
    const which = 'ladderIds' in where ? sql`v.ladder_id = ANY(${array(where.ladderIds, 'uuid')})` : sql`v.id = ANY(${array(where.versionIds, 'uuid')})`;
    return this.rows<VersionRow>(sql`
      SELECT v.id AS "versionId", v.ladder_id AS "ladderId", v.number, v.description, v.frozen_at::text AS "frozenAt",
        CASE WHEN v.frozen_at IS NULL THEN 'draft' WHEN v.live_from IS NULL THEN 'waiting' WHEN v.live_until IS NULL THEN 'live' ELSE 'past' END AS state,
        coalesce((SELECT json_agg(t.tier_id ORDER BY t.rank) FROM ${this.t.ladder_version_tiers} t WHERE t.version_id = v.id), '[]'::json) AS "tierIds"
      FROM ${this.t.ladder_versions} v WHERE ${which}${this.ofTenant('v')} ORDER BY v.number NULLS LAST`);
  }

  async createDraft(ladderId: string): Promise<string> {
    const [row] = await this.rows<{ id: string }>(sql`
      INSERT INTO ${this.t.ladder_versions} (${this.tenantColumn}ladder_id) VALUES (${this.tenantValue}${ladderId}::uuid) RETURNING id`);
    return (row as { id: string }).id;
  }

  /** The tiers of those versions, each with its tree of conditions: one statement, and one for each kind they use. */
  async trees(versionIds: readonly string[], kinds: ConditionKinds): Promise<Map<string, VersionTree>> {
    if (versionIds.length === 0) return new Map();
    const ids = array(versionIds, 'uuid');
    const tiers = await this.rows<{ versionTierId: string; versionId: string; tierId: string; name: string }>(sql`
      SELECT t.id AS "versionTierId", t.version_id AS "versionId", t.tier_id AS "tierId", t.name
      FROM ${this.t.ladder_version_tiers} t WHERE t.version_id = ANY(${ids})${this.ofTenant('t')} ORDER BY t.version_id, t.rank`);
    const nodes = await this.rows<NodeRow>(sql`
      SELECT n.id, n.version_tier_id AS "versionTierId", n.parent_id AS "parentId", n.kind, g.count
      FROM ${this.t.ladder_version_tiers} t
      JOIN ${this.t.ladder_version_tier_nodes} n ON n.version_tier_id = t.id
      LEFT JOIN ${this.t.ladder_at_least_groups} g ON g.id = n.id
      WHERE t.version_id = ANY(${ids})${this.ofTenant('t')} ORDER BY n.position`);
    const leaves = await this.leaves(nodes, kinds);
    const under = groupBy(nodes, (node) => node.parentId ?? node.versionTierId);
    const build = (node: NodeRow): Condition =>
      leaves.get(node.id) ?? { id: node.id, kind: node.kind as never, ...(node.count === null ? {} : { count: node.count }), of: (under.get(node.id) ?? []).map(build) };
    const trees = new Map(versionIds.map((versionId) => [versionId, [] as VersionTree[number][]]));
    for (const { versionId, versionTierId, tierId, name } of tiers) {
      const [root] = under.get(versionTierId) ?? [];
      trees.get(versionId)?.push({ id: tierId, versionTierId, name, conditions: root ? build(root) : null });
    }
    return trees;
  }

  private async leaves(nodes: readonly { readonly id: string; readonly kind: string }[], kinds: ConditionKinds): Promise<Map<string, LeafCondition>> {
    const all = new Map<string, LeafCondition>();
    for (const [kind, ofKind] of groupBy(nodes.filter((node) => Object.hasOwn(kinds, node.kind)), (node) => node.kind)) {
      const table = kinds[kind]?.table as PgTable;
      const rows = await this.tx.select().from(table).where(inArray(idColumn(table), ofKind.map((node) => node.id)));
      for (const row of rows as unknown as LeafCondition[]) all.set(row.id, row);
    }
    return all;
  }

  /** Every condition that reads another ladder's tier, in every version in force of the tenant. */
  async conditionsThatRead(kinds: ConditionKinds): Promise<{ ladderId: string; versionId: string; tierId: string }[]> {
    const reading = Object.keys(kinds).filter((kind) => kinds[kind]?.readsTier);
    const nodes = await this.rows<{ id: string; kind: string; ladderId: string; versionId: string }>(sql`
      SELECT n.id, n.kind, v.ladder_id AS "ladderId", v.id AS "versionId"
      FROM ${this.t.ladder_versions} v
      JOIN ${this.t.ladder_version_tiers} t ON t.version_id = v.id
      JOIN ${this.t.ladder_version_tier_nodes} n ON n.version_tier_id = t.id
      WHERE v.frozen_at IS NOT NULL AND v.live_until IS NULL AND n.kind = ANY(${array(reading, 'text')})${this.ofTenant('v')}`);
    const leaves = await this.leaves(nodes, kinds);
    return nodes.flatMap(({ id: nodeId, kind, ladderId, versionId }) => {
      const tierId = kinds[kind]?.readsTier?.(leaves.get(nodeId) as LeafCondition);
      return tierId === undefined ? [] : [{ ladderId, versionId, tierId }];
    });
  }

  /** Replaces what a draft says. The caller holds the draft (`lockDraft`). */
  async replaceDefinition(ladderId: string, versionId: string, tiers: readonly TierToKeep[], description: string | null, kinds: ConditionKinds): Promise<void> {
    await this.tx.execute(sql`DELETE FROM ${this.t.ladder_version_tiers} t WHERE t.version_id = ${versionId}::uuid${this.ofTenant('t')}`);
    await this.tx.execute(sql`UPDATE ${this.t.ladder_versions} v SET description = ${description} WHERE v.id = ${versionId}::uuid${this.ofTenant('v')}`);
    if (tiers.length === 0) return;
    await this.tx.execute(sql`
      INSERT INTO ${this.t.ladder_tiers} (id, ${this.tenantColumn}ladder_id)
      SELECT x.id, ${this.tenantValue}${ladderId}::uuid FROM unnest(${array(tiers.filter((tier) => tier.isNew).map((tier) => tier.id), 'uuid')}) AS x(id)`);
    const kept = await this.rows<{ id: string; tierId: string }>(sql`
      INSERT INTO ${this.t.ladder_version_tiers} (${this.tenantColumn}ladder_id, version_id, tier_id, rank, name)
      SELECT ${this.tenantValue}${ladderId}::uuid, ${versionId}::uuid, x.tier_id, x.rank, x.name
      FROM unnest(${array(tiers.map((tier) => tier.id), 'uuid')}, ${array(tiers.map((_tier, i) => i + 1), 'int')}, ${array(tiers.map((tier) => tier.name), 'text')}) AS x(tier_id, rank, name)
      RETURNING id, tier_id AS "tierId"`);
    const versionTierOf = new Map(kept.map((row) => [row.tierId, row.id]));
    const nodes = tiers.flatMap((tier) => (tier.conditions ? nodesOf(tier.conditions, versionTierOf.get(tier.id) as string) : []));
    if (nodes.length === 0) return;
    await this.tx.execute(sql`
      INSERT INTO ${this.t.ladder_version_tier_nodes} (id, ${this.tenantColumn}version_tier_id, parent_id, kind, position)
      SELECT x.id, ${this.tenantValue}x.version_tier_id, x.parent_id, x.kind, x.position
      FROM unnest(${array(nodes.map((n) => n.condition.id), 'uuid')}, ${array(nodes.map((n) => n.versionTierId), 'uuid')}, ${array(nodes.map((n) => n.parentId), 'uuid')},
        ${array(nodes.map((n) => n.condition.kind), 'text')}, ${array(nodes.map((n) => n.position), 'int')}) AS x(id, version_tier_id, parent_id, kind, position)`);
    const counted = nodes.flatMap(({ condition }) => (isGroup(condition) && condition.count ? [{ id: condition.id, count: condition.count }] : []));
    if (counted.length > 0) {
      await this.tx.execute(sql`
        INSERT INTO ${this.t.ladder_at_least_groups} (id, ${this.tenantColumn}count)
        SELECT x.id, ${this.tenantValue}x.count FROM unnest(${array(counted.map((c) => c.id), 'uuid')}, ${array(counted.map((c) => c.count), 'int')}) AS x(id, count)`);
    }
    const leaves = nodes.flatMap(({ condition }) => (isGroup(condition) ? [] : [condition]));
    for (const [kind, rows] of groupBy(leaves, (leaf) => leaf.kind)) {
      const table = kinds[kind]?.table as PgTable;
      const tenant = this.tenant ? { [propertyOf(table, this.tenant.column)]: this.tenant.id } : {};
      await this.tx.insert(table).values(rows.map((row) => ({ ...row, ...tenant })) as never);
    }
  }

  // ── Where subjects stand ───────────────────────────────────────────────────

  /** Now, by the database, in milliseconds. Read after the locks: before them it could be earlier than a move already written. */
  async clock(): Promise<Date> {
    const [row] = await this.rows<{ now: number }>(sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`);
    return new Date((row as { now: number }).now);
  }

  /** The ladders for that kind of subject where one of those has a membership or a worked-out row. */
  async laddersWithRowsOf(subjectType: string, subjectIds: readonly string[]): Promise<string[]> {
    const theirs = (table: PgTable) => sql`
      SELECT x.ladder_id AS "ladderId" FROM ${table} x JOIN ${this.t.ladders} l ON l.id = x.ladder_id
      WHERE l.subject_type = ${subjectType} AND x.subject_id = ANY(${array(subjectIds, 'uuid')})${this.ofTenant('x')}`;
    const rows = await this.rows<{ ladderId: string }>(sql`${theirs(this.t.ladder_memberships)} UNION ${theirs(this.t.ladder_next_memberships)}`);
    return rows.map((row) => row.ladderId);
  }

  /** By ladder, then subject: the moves since it last entered for the ladders in `remembering`, only the latest for the rest. */
  async events(
    subjectIds: readonly string[],
    ladderIds: readonly string[],
    remembering: readonly string[],
  ): Promise<Map<string, Map<string, MembershipEvent[]>>> {
    const rows = await this.rows<MembershipEvent & { ladderId: string; subjectId: string }>(sql`
      SELECT e.ladder_id AS "ladderId", e.subject_id AS "subjectId", e.number, e.version_id AS "versionId", e.move,
        e.from_tier_id AS "fromTierId", e.to_tier_id AS "toTierId"
      FROM ${this.t.ladder_membership_events} e
      JOIN (
        SELECT x.ladder_id, x.subject_id, max(x.number) AS latest, max(x.number) FILTER (WHERE x.move = 'enter') AS entered
        FROM ${this.t.ladder_membership_events} x
        WHERE x.subject_id = ANY(${array(subjectIds, 'uuid')}) AND x.ladder_id = ANY(${array(ladderIds, 'uuid')})${this.ofTenant('x')}
        GROUP BY x.ladder_id, x.subject_id
      ) s ON s.ladder_id = e.ladder_id AND s.subject_id = e.subject_id
      WHERE e.number >= CASE WHEN e.ladder_id = ANY(${array(remembering, 'uuid')}) THEN s.entered ELSE s.latest END${this.ofTenant('e')}
      ORDER BY e.number`);
    const byLadder = new Map<string, Map<string, MembershipEvent[]>>();
    for (const { ladderId, subjectId, ...event } of rows) {
      const bySubject = byLadder.get(ladderId) ?? new Map<string, MembershipEvent[]>();
      byLadder.set(ladderId, bySubject);
      bySubject.set(subjectId, [...(bySubject.get(subjectId) ?? []), event]);
    }
    return byLadder;
  }

  /** Writes the moves: an event each, its causes, and the membership it leaves. */
  async record(placements: readonly Placement[], at: Date): Promise<void> {
    const moves = placements.flatMap(({ ladderId, subjectId, move }) => (move ? [{ ladderId, subjectId, ...move }] : []));
    if (moves.length === 0) return;
    const column = <K extends keyof (typeof moves)[number]>(name: K, type: string) => array(moves.map((move) => move[name]), type);
    const written = await this.rows<{ id: string; ladderId: string; subjectId: string }>(sql`
      INSERT INTO ${this.t.ladder_membership_events} (${this.tenantColumn}ladder_id, subject_id, number, version_id, move, from_tier_id, to_tier_id, occurred_at)
      SELECT ${this.tenantValue}x.ladder_id, x.subject_id, x.number, x.version_id, x.move::ladder_membership_event_move, x.from_tier_id, x.to_tier_id, ${at.toISOString()}::timestamptz
      FROM unnest(${column('ladderId', 'uuid')}, ${column('subjectId', 'uuid')}, ${column('number', 'int')}, ${column('versionId', 'uuid')}, ${column('move', 'text')},
        ${column('fromTierId', 'uuid')}, ${column('toTierId', 'uuid')}) AS x(ladder_id, subject_id, number, version_id, move, from_tier_id, to_tier_id)
      RETURNING id, ladder_id AS "ladderId", subject_id AS "subjectId"`);
    const eventOf = new Map(written.map((row) => [`${row.ladderId} ${row.subjectId}`, row.id]));
    const eventIdOf = (move: { ladderId: string; subjectId: string }) => eventOf.get(`${move.ladderId} ${move.subjectId}`) as string;

    const causes = moves.flatMap((move) =>
      move.causes.map((cause) => {
        const condition = cause.because === 'condition' ? cause : null;
        const source: SourceRow | undefined = condition?.source;
        return {
          eventId: eventIdOf(move),
          because: cause.because,
          nodeId: condition?.conditionId ?? null,
          reading: condition?.reading ?? null,
          sourceType: source?.type ?? null,
          sourceId: source?.id ?? null,
        };
      }),
    );
    if (causes.length > 0) {
      const of = <K extends keyof (typeof causes)[number]>(name: K, type: string) => array(causes.map((cause) => cause[name]), type);
      await this.tx.execute(sql`
        INSERT INTO ${this.t.ladder_membership_event_causes} (${this.tenantColumn}event_id, because, node_id, reading, source_type, source_id)
        SELECT ${this.tenantValue}x.event_id, x.because::ladder_membership_event_cause_because, x.node_id, x.reading::ladder_membership_event_cause_reading, x.source_type, x.source_id
        FROM unnest(${of('eventId', 'uuid')}, ${of('because', 'text')}, ${of('nodeId', 'uuid')}, ${of('reading', 'text')}, ${of('sourceType', 'text')}, ${of('sourceId', 'uuid')})
          AS x(event_id, because, node_id, reading, source_type, source_id)`);
    }
    await this.keepMemberships(sql`e.id = ANY(${array(written.map((row) => row.id), 'uuid')})`);
  }

  /** The memberships those events leave: none after an `exit`, else one on the tier moved to. */
  private async keepMemberships(events: SQL): Promise<void> {
    await this.tx.execute(sql`
      DELETE FROM ${this.t.ladder_memberships} m USING ${this.t.ladder_membership_events} e
      WHERE ${events} AND e.move = 'exit' AND m.ladder_id = e.ladder_id AND m.subject_id = e.subject_id${this.ofTenant('m')}${this.ofTenant('e')}`);
    const tenant = this.tenant ? sql`e.${id(this.tenant.column)}, ` : sql``;
    await this.tx.execute(sql`
      INSERT INTO ${this.t.ladder_memberships} (${this.tenantColumn}ladder_id, subject_id, tier_id, event_id)
      SELECT ${tenant}e.ladder_id, e.subject_id, e.to_tier_id, e.id FROM ${this.t.ladder_membership_events} e
      WHERE ${events} AND e.move <> 'exit'${this.ofTenant('e')}
      ON CONFLICT (${this.tenantColumn}ladder_id, subject_id) DO UPDATE SET tier_id = excluded.tier_id, event_id = excluded.event_id`);
  }

  /**
   * Forgets subjects that no longer exist: no `exit`, for they did not leave. A membership goes with its event. Only on
   * the ladders for that kind of subject: an id that is no customer may well be an application, with a history to keep.
   */
  async forget(subjectType: string, subjectIds: readonly string[]): Promise<void> {
    for (const table of [this.t.ladder_membership_events, this.t.ladder_next_memberships]) {
      await this.tx.execute(sql`
        DELETE FROM ${table} x USING ${this.t.ladders} l
        WHERE l.id = x.ladder_id AND l.subject_type = ${subjectType} AND x.subject_id = ANY(${array(subjectIds, 'uuid')})${this.ofTenant('x')}`);
    }
  }

  /** A page of subjects that stand on one of those ladders, in id order. */
  async subjectsStandingOn(ladderId: string, after: string | null, limit: number): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(sql`
      SELECT m.subject_id AS id FROM ${this.t.ladder_memberships} m
      WHERE m.ladder_id = ${ladderId}::uuid AND (${after}::uuid IS NULL OR m.subject_id > ${after}::uuid)${this.ofTenant('m')} ORDER BY m.subject_id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  }

  /** A page of the subjects of a type that any row is about, in id order. */
  async subjectsWithRows(subjectType: string, after: string | null, limit: number): Promise<string[]> {
    const page = (table: PgTable) => sql`
      SELECT x.subject_id AS id FROM ${table} x JOIN ${this.t.ladders} l ON l.id = x.ladder_id
      WHERE l.subject_type = ${subjectType} AND (${after}::uuid IS NULL OR x.subject_id > ${after}::uuid)${this.ofTenant('x')}`;
    const rows = await this.rows<{ id: string }>(sql`${page(this.t.ladder_membership_events)} UNION ${page(this.t.ladder_next_memberships)} ORDER BY id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  }

  // ── A version that is waiting, and the swap ────────────────────────────────

  async withoutNext(versionId: string, subjectIds: readonly string[]): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(sql`
      SELECT x.id FROM unnest(${array(subjectIds, 'uuid')}) AS x(id)
      WHERE NOT EXISTS (SELECT 1 FROM ${this.t.ladder_next_memberships} n WHERE n.version_id = ${versionId}::uuid AND n.subject_id = x.id${this.ofTenant('n')}) ORDER BY x.id`);
    return rows.map((row) => row.id);
  }

  /** Who stands on the ladder and was not worked out: they left it, or are gone. */
  async standingWithoutNext(ladderId: string, versionId: string, limit: number): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(sql`
      SELECT m.subject_id AS id FROM ${this.t.ladder_memberships} m
      WHERE m.ladder_id = ${ladderId}::uuid${this.ofTenant('m')}
        AND NOT EXISTS (SELECT 1 FROM ${this.t.ladder_next_memberships} n WHERE n.version_id = ${versionId}::uuid AND n.subject_id = m.subject_id)
      ORDER BY m.subject_id LIMIT ${limit}`);
    return rows.map((row) => row.id);
  }

  async writeNext(ladderId: string, versionId: string, placed: readonly { readonly subjectId: string; readonly tierId: string | null }[]): Promise<void> {
    if (placed.length === 0) return;
    await this.tx.execute(sql`
      INSERT INTO ${this.t.ladder_next_memberships} (${this.tenantColumn}ladder_id, version_id, subject_id, tier_id)
      SELECT ${this.tenantValue}${ladderId}::uuid, ${versionId}::uuid, x.subject_id, x.tier_id
      FROM unnest(${array(placed.map((p) => p.subjectId), 'uuid')}, ${array(placed.map((p) => p.tierId), 'uuid')}) AS x(subject_id, tier_id)
      ON CONFLICT (${this.tenantColumn}version_id, subject_id) DO UPDATE SET tier_id = excluded.tier_id`);
  }

  async deleteNext(ladderId: string, subjectIds?: readonly string[]): Promise<void> {
    const some = subjectIds ? sql` AND n.subject_id = ANY(${array(subjectIds, 'uuid')})` : sql``;
    await this.tx.execute(sql`DELETE FROM ${this.t.ladder_next_memberships} n WHERE n.ladder_id = ${ladderId}::uuid${some}${this.ofTenant('n')}`);
  }

  /** What a waiting version would move: how many subjects from which tier to which. */
  async nextMoves(ladderId: string, versionId: string): Promise<{ from: string | null; to: string | null; subjects: number }[]> {
    return this.rows(sql`SELECT m.tier_id AS "from", n.tier_id AS "to", count(*)::int AS subjects ${this.nextThatDiffer(ladderId, versionId)} GROUP BY 1, 2 ORDER BY 3 DESC`);
  }

  private nextThatDiffer(ladderId: string, versionId: string): SQL {
    return sql`
      FROM ${this.t.ladder_next_memberships} n
      LEFT JOIN ${this.t.ladder_memberships} m ON m.ladder_id = n.ladder_id AND m.subject_id = n.subject_id${this.ofTenant('m')}
      WHERE n.ladder_id = ${ladderId}::uuid AND n.version_id = ${versionId}::uuid AND n.tier_id IS DISTINCT FROM m.tier_id${this.ofTenant('n')}`;
  }

  /**
   * Rewrites who stands where to what was worked out. The caller has just put the version live, so it holds the ladder
   * alone, and no event of this version exists yet: the ones it has are the swap's. `words` is the move for each pair
   * of tiers that occurs, so SQL has no second rule for it.
   */
  async swap(
    ladderId: string,
    versionId: string,
    words: readonly { readonly from: string | null; readonly to: string | null; readonly move: Move }[],
    at: Date,
  ): Promise<void> {
    if (words.length > 0) {
      await this.tx.execute(sql`
        INSERT INTO ${this.t.ladder_membership_events} (${this.tenantColumn}ladder_id, subject_id, number, version_id, move, from_tier_id, to_tier_id, occurred_at)
        SELECT ${this.tenantValue}d.ladder_id, d.subject_id,
          coalesce((SELECT max(e.number) FROM ${this.t.ladder_membership_events} e WHERE e.ladder_id = d.ladder_id AND e.subject_id = d.subject_id${this.ofTenant('e')}), 0) + 1,
          ${versionId}::uuid, w.move::ladder_membership_event_move, d.from_id, d.to_id, ${at.toISOString()}::timestamptz
        FROM (SELECT n.ladder_id, n.subject_id, m.tier_id AS from_id, n.tier_id AS to_id ${this.nextThatDiffer(ladderId, versionId)}) d
        JOIN unnest(${array(words.map((w) => w.from), 'uuid')}, ${array(words.map((w) => w.to), 'uuid')}, ${array(words.map((w) => w.move), 'text')}) AS w(from_id, to_id, move)
          ON w.from_id IS NOT DISTINCT FROM d.from_id AND w.to_id IS NOT DISTINCT FROM d.to_id`);
      await this.becauseOfVersion(versionId);
      await this.keepMemberships(sql`e.version_id = ${versionId}::uuid`);
    }
    await this.deleteNext(ladderId);
  }

  /** Everyone leaves a ladder whose version has just ended. */
  async exitAll(ladderId: string, versionId: string, at: Date): Promise<void> {
    const left = await this.rows<{ id: string }>(sql`
      INSERT INTO ${this.t.ladder_membership_events} (${this.tenantColumn}ladder_id, subject_id, number, version_id, move, from_tier_id, occurred_at)
      SELECT ${this.tenantValue}m.ladder_id, m.subject_id, last.number + 1, ${versionId}::uuid, 'exit', m.tier_id, ${at.toISOString()}::timestamptz
      FROM ${this.t.ladder_memberships} m JOIN ${this.t.ladder_membership_events} last ON last.id = m.event_id
      WHERE m.ladder_id = ${ladderId}::uuid${this.ofTenant('m')} RETURNING id`);
    if (left.length > 0) {
      const events = array(left.map((row) => row.id), 'uuid');
      await this.tx.execute(sql`
        INSERT INTO ${this.t.ladder_membership_event_causes} (${this.tenantColumn}event_id, because) SELECT ${this.tenantValue}x.id, 'version' FROM unnest(${events}) AS x(id)`);
      await this.keepMemberships(sql`e.id = ANY(${events})`);
    }
    await this.deleteNext(ladderId);
  }

  private async becauseOfVersion(versionId: string): Promise<void> {
    await this.tx.execute(sql`
      INSERT INTO ${this.t.ladder_membership_event_causes} (${this.tenantColumn}event_id, because)
      SELECT ${this.tenantValue}e.id, 'version' FROM ${this.t.ladder_membership_events} e WHERE e.version_id = ${versionId}::uuid${this.ofTenant('e')}`);
  }
}

interface NodeRow {
  readonly id: string;
  readonly versionTierId: string;
  readonly parentId: string | null;
  readonly kind: string;
  readonly count: number | null;
}

/** A tree as rows, each after its parent, numbered among its siblings from 1. */
function nodesOf(condition: Condition, versionTierId: string, parentId: string | null = null, position = 1): { condition: Condition; versionTierId: string; parentId: string | null; position: number }[] {
  const below = isGroup(condition) ? condition.of.flatMap((child, i) => nodesOf(child, versionTierId, condition.id, i + 1)) : [];
  return [{ condition, versionTierId, parentId, position }, ...below];
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

const idColumn = (table: PgTable): PgColumn => getColumns(table).id as PgColumn;
/** The property a table has a database column under. */
function propertyOf(table: PgTable, column: string): string {
  const found = Object.entries(getColumns(table)).find(([, each]) => (each as PgColumn).name === column);
  if (!found) throw new Error(`a condition kind's table has no column '${column}': it inherits ladder_version_tier_node, so it takes the tenant from there`);
  return found[0];
}
