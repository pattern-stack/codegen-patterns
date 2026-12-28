/**
 * ActivityEntityRepository<TEntity, TTable>
 *
 * Family-specific base for activity / interaction entities (emails, calls,
 * meetings, messages, transcripts). Adds date-range queries, actor (`user_id`)
 * scoping, recency ordering, and **config-driven subject scoping** — the
 * subject FK column is resolved from the concrete repo's `patternConfig`
 * (ADR-031 §4) rather than hardcoded, so the same base serves a CRM
 * `opportunity`-scoped activity and a swe-brain `person`-scoped interaction.
 *
 * Concrete repos extend this and declare their table + behaviors, and (when
 * they use the subject finders) a `patternConfig` carrying `subject` /
 * `subjectColumn` / `occurredAt`. The template emits that property from the
 * entity's `config: { Activity: {...} }` block. See ACTIVITY-SUBJECT-1.
 */
import { camelCase } from '../camel-case';
import { eq, between, desc } from 'drizzle-orm';
import type { AnyRelations } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { requestDay } from '../http/request';
import { BaseRepository } from './base-repository';

/**
 * Per-entity Activity config (matches `ActivityPatternConfigSchema` in
 * `src/patterns/library/activity.pattern.ts`). Carried on the concrete repo as
 * `patternConfig` and read here to resolve column names at runtime.
 */
export interface ActivityPatternConfig {
  /** Subject entity name → derives the FK column `<subject>_id`. */
  subject?: string;
  /** Explicit snake_case FK column, when it does not follow `<subject>_id`. */
  subjectColumn?: string;
  /** snake_case recency-ordering column; defaults to `occurred_at`. */
  occurredAt?: string;
}

/**
 * What the two ends of a date range are, by the recency column's Drizzle class (DATE-1). A day given for a moment would
 * leave out most of its last day, and begin in the zone of the database session.
 */
const RANGE_ENDS: Readonly<Record<string, { takes: string; is: (end: unknown) => boolean }>> = {
  PgDateString: { takes: "days, as '2027-03-12'", is: (end) => requestDay.safeParse(end).success },
  PgTimestamp: { takes: 'moments, as `Date`s', is: (end) => end instanceof Date && !Number.isNaN(end.getTime()) },
};

export abstract class ActivityEntityRepository<
  TEntity,
  TTable extends PgTable,
  TRelations extends AnyRelations,
> extends BaseRepository<TEntity, TTable, TRelations> {
  /**
   * Per-entity Activity config. The template emits this from `config:
   * { Activity: {...} }`; entities that only use date-range / user scoping omit
   * it (and must not call the subject finders).
   */
  protected readonly patternConfig?: ActivityPatternConfig;

  /**
   * camelCase key for the recency-ordering column. Defaults to `occurredAt`
   * (column `occurred_at`); override via `patternConfig.occurredAt`.
   */
  protected get occurredAtColumn(): string {
    const snake = this.patternConfig?.occurredAt ?? 'occurred_at';
    return camelCase(snake);
  }

  /**
   * camelCase key for the subject FK column, resolved from `patternConfig`:
   * `subjectColumn` (explicit) → `<subject>_id` (derived). Throws when neither
   * is configured — the subject finders are unusable without it, and a clear
   * error beats a silent `undefined` column index.
   */
  protected get subjectColumn(): string {
    const explicit = this.patternConfig?.subjectColumn;
    if (explicit) return camelCase(explicit);
    const subject = this.patternConfig?.subject;
    if (subject) return camelCase(`${subject}_id`);
    throw new Error(
      'ActivityEntityRepository: subject finders require a subject column. ' +
        "Set `config: { Activity: { subject: '<entity>' } }` (→ <entity>_id) " +
        "or `config: { Activity: { subjectColumn: '<column>' } }` on the entity YAML.",
    );
  }

  /**
   * Find activities within a date range, by the recency column, both ends inclusive. Over a `date` column the ends are
   * days as text; over a moment column they are `Date`s. Anything else throws.
   */
  async findByDateRange(start: Date | string, end: Date | string): Promise<TEntity[]> {
    const column = this.col(this.occurredAtColumn);
    const ends = RANGE_ENDS[column.columnType];
    if (ends === undefined) {
      throw new Error(`findByDateRange: '${column.name}' is a ${column.columnType} column, and a range is over days or moments.`);
    }
    if (!ends.is(start) || !ends.is(end)) {
      throw new Error(`findByDateRange: '${column.name}' takes ${ends.takes}.`);
    }
    const rows = await this.baseQuery(between(column, start, end));
    return rows as TEntity[];
  }

  /**
   * Find all activities for a specific user (actor / owner scoping).
   */
  async findByUserId(userId: string): Promise<TEntity[]> {
    const rows = await this.baseQuery(eq(this.col('userId'), userId));
    return rows as TEntity[];
  }

  /**
   * Find all activities for a specific subject (config-driven FK column).
   */
  async findBySubjectId(subjectId: string): Promise<TEntity[]> {
    const rows = await this.baseQuery(eq(this.col(this.subjectColumn), subjectId));
    return rows as TEntity[];
  }

  /**
   * Find the most recent activities for a subject, ordered by the recency
   * column descending.
   */
  async findRecentBySubjectId(subjectId: string, limit = 10): Promise<TEntity[]> {
    const rows = await this.baseQuery(eq(this.col(this.subjectColumn), subjectId))
      .orderBy(desc(this.col(this.occurredAtColumn)))
      .limit(limit);
    return rows as TEntity[];
  }
}
