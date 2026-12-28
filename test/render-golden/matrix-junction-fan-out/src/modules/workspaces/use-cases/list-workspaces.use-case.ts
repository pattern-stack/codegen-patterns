
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { WorkspaceService } from '../workspace.service';
import type { workspaces } from '../workspace.entity';
import type { WorkspaceShapes, WorkspaceReadOptions, WorkspaceResultOfRead } from '../workspace.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListWorkspacesUseCase {
  constructor(private readonly service: WorkspaceService) {}

  execute<R extends WorkspaceReadOptions = typeof WorkspaceShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof workspaces> } = {},
  ): Promise<Page<WorkspaceResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
