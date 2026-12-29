/**
 * ActivityEntityService<TRepo, TEntity>
 *
 * Family-specific base service for activity / interaction entities. Delegates
 * to an activity repository that provides date-range, actor (`user_id`), and
 * config-driven subject queries. The subject FK column is resolved inside the
 * repository from its `patternConfig` (ADR-031 §4) — the service is
 * subject-name-agnostic. See ACTIVITY-SUBJECT-1.
 */
import { BaseService, type IBaseRepository } from './base-service';
import { declareLibraryReads } from './read-surface';

export interface IActivityEntityRepository<TEntity> extends IBaseRepository<TEntity> {
  findByDateRange(start: Date | string, end: Date | string): Promise<TEntity[]>;
  findByUserId(userId: string): Promise<TEntity[]>;
  findBySubjectId(subjectId: string): Promise<TEntity[]>;
  findRecentBySubjectId(subjectId: string, limit?: number): Promise<TEntity[]>;
}

export abstract class ActivityEntityService<
  TRepo extends IActivityEntityRepository<TEntity>,
  TEntity,
> extends BaseService<TRepo, TEntity> {
  /**
   * Find activities within a date range (inclusive).
   */
  async findByDateRange(start: Date | string, end: Date | string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findByDateRange(start, end);
  }

  /**
   * Find all activities for a specific user (actor / owner scoping).
   */
  async findByUser(userId: string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findByUserId(userId);
  }

  /**
   * Find all activities for a specific subject (config-driven FK column).
   */
  async findBySubject(subjectId: string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findBySubjectId(subjectId);
  }

  /**
   * Find the most recent activities for a subject.
   */
  async findRecent(subjectId: string, limit?: number): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findRecentBySubjectId(subjectId, limit);
  }
}

declareLibraryReads(ActivityEntityService, ['findByDateRange', 'findByUser', 'findBySubject', 'findRecent']);
