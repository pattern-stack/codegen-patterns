
import { Injectable } from '@nestjs/common';
import { TaskService } from '../task.service';
import type { TaskShapes, TaskReadOptions, TaskResultOfRead } from '../task.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindTaskByIdUseCase {
  constructor(private readonly service: TaskService) {}

  execute<R extends TaskReadOptions = typeof TaskShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<TaskResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
