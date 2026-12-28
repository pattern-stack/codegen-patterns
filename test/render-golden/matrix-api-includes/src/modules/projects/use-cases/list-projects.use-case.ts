
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ProjectService } from '../project.service';
import type { projects } from '../project.entity';
import type { ProjectShapes, ProjectReadOptions, ProjectResultOfRead } from '../project.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListProjectsUseCase {
  constructor(private readonly service: ProjectService) {}

  execute<R extends ProjectReadOptions = typeof ProjectShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof projects> } = {},
  ): Promise<Page<ProjectResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
