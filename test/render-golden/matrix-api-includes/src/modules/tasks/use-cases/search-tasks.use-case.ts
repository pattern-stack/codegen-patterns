
import { Injectable } from '@nestjs/common';
import type { Page } from '@shared/http/page';
import { TaskService, type SearchTasksInput } from '../task.service';
import { TaskShapes, type TaskResultOfRead } from '../task.shapes';

/** One line (LAYER-2): the service's `search` ANDs the declared filters and pages through the list. */
@Injectable()
export class SearchTasksUseCase {
  constructor(private readonly service: TaskService) {}

  execute(searchInput: SearchTasksInput): Promise<Page<TaskResultOfRead<typeof TaskShapes.http.summary>>> {
    // SHAPES-1: a way in from outside (the search route, its command), so its rows are the HTTP summary, which leaves
    // out any hop to an entity with no HTTP data plane.
    return this.service.search(searchInput, { read: TaskShapes.http.summary });
  }
}
