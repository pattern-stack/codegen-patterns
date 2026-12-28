
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { SyncCursorService } from '../sync-cursor.service';
import type { sync_cursors } from '../sync-cursor.entity';
import type { SyncCursorShapes, SyncCursorReadOptions, SyncCursorResultOfRead } from '../sync-cursor.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListSyncCursorsUseCase {
  constructor(private readonly service: SyncCursorService) {}

  execute<R extends SyncCursorReadOptions = typeof SyncCursorShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof sync_cursors> } = {},
  ): Promise<Page<SyncCursorResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
