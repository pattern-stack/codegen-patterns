
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { TaskService } from '../task.service';
import type { tasks } from '../task.entity';
import type { TaskShapes, TaskReadOptions, TaskResultOfRead } from '../task.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListTasksUseCase {
  constructor(private readonly service: TaskService) {}

  execute<R extends TaskReadOptions = typeof TaskShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof tasks> } = {},
  ): Promise<Page<TaskResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
