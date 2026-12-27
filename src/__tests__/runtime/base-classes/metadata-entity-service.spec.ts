/**
 * MetadataEntityService unit tests
 *
 * Verifies that family-specific methods delegate to the repository.
 */
import { describe, it, expect, mock } from 'bun:test';
import { MetadataEntityService, type IMetadataEntityRepository } from '../../../../runtime/base-classes/metadata-entity-service';
import { acting } from '../../../../test/_acting';

interface TestEntity {
  id: string;
  fieldName: string;
}

class TestMetadataService extends MetadataEntityService<
  IMetadataEntityRepository<TestEntity>,
  TestEntity
> {
  protected override requireRead(): void {
    this.access.require('note.read');
  }
}

function makeMockRepo(
  overrides: Partial<IMetadataEntityRepository<TestEntity>> = {},
): IMetadataEntityRepository<TestEntity> {
  return {
    findById: mock(async () => null),
    findByIds: mock(async () => []),
    list: mock(async () => []),
    count: mock(async () => 0),
    exists: mock(async () => false),
    create: mock(async (input) => ({ id: 'new', ...input } as TestEntity)),
    update: mock(async (id, input) => ({ id, ...input } as TestEntity)),
    delete: mock(async () => undefined),
    findByEntityIdAndType: mock(async () => []),
    listByEntityId: mock(async () => []),
    listHistoryByEntityId: mock(async () => []),
    ...overrides,
  };
}

describe('MetadataEntityService', () => {
  describe('findByEntityIdAndType', () => {
    it('delegates to repository.findByEntityIdAndType', async () => {
      const entities: TestEntity[] = [{ id: '1', fieldName: 'status' }];
      const repo = makeMockRepo({ findByEntityIdAndType: mock(async () => entities) });
      const service = acting({ holds: ['note.read'] }, new TestMetadataService(repo));

      const result = await service.findByEntityIdAndType('opp-1', 'opportunity');
      expect(result).toEqual(entities);
      expect(repo.findByEntityIdAndType).toHaveBeenCalledWith('opp-1', 'opportunity');
    });
  });

  describe('listByEntity', () => {
    it('delegates to repository.listByEntityId', async () => {
      const entities: TestEntity[] = [{ id: '1', fieldName: 'status' }];
      const repo = makeMockRepo({ listByEntityId: mock(async () => entities) });
      const service = acting({ holds: ['note.read'] }, new TestMetadataService(repo));

      const result = await service.listByEntity('e1');
      expect(result).toEqual(entities);
      expect(repo.listByEntityId).toHaveBeenCalledWith('e1');
    });
  });

  describe('listHistory', () => {
    it('delegates to repository.listHistoryByEntityId', async () => {
      const entities: TestEntity[] = [{ id: '1', fieldName: 'status' }];
      const repo = makeMockRepo({ listHistoryByEntityId: mock(async () => entities) });
      const service = acting({ holds: ['note.read'] }, new TestMetadataService(repo));

      const result = await service.listHistory('e1');
      expect(result).toEqual(entities);
      expect(repo.listHistoryByEntityId).toHaveBeenCalledWith('e1');
    });
  });
});
