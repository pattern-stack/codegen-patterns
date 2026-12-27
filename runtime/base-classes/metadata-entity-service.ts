/**
 * MetadataEntityService<TRepo, TEntity>
 *
 * Family-specific base service for metadata entities.
 * Delegates to a metadata repository that provides entity-scoped
 * lookups and history.
 */
import { BaseService, type IBaseRepository } from './base-service';
import { declareLibraryReads } from './read-surface';

export interface IMetadataEntityRepository<TEntity> extends IBaseRepository<TEntity> {
  findByEntityIdAndType(entityId: string, entityType: string): Promise<TEntity[]>;
  listByEntityId(entityId: string): Promise<TEntity[]>;
  listHistoryByEntityId(entityId: string): Promise<TEntity[]>;
}

export abstract class MetadataEntityService<
  TRepo extends IMetadataEntityRepository<TEntity>,
  TEntity,
> extends BaseService<TRepo, TEntity> {
  /**
   * Find metadata records by entity ID and entity type (EAV polymorphic lookup).
   */
  async findByEntityIdAndType(entityId: string, entityType: string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.findByEntityIdAndType(entityId, entityType);
  }

  /**
   * List all metadata records for an entity.
   */
  async listByEntity(entityId: string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.listByEntityId(entityId);
  }

  /**
   * List metadata history for an entity, ordered by validFrom desc.
   */
  async listHistory(entityId: string): Promise<TEntity[]> {
    this.requireRead();
    return this.repository.listHistoryByEntityId(entityId);
  }
}

declareLibraryReads(MetadataEntityService, ['findByEntityIdAndType', 'listByEntity', 'listHistory']);
