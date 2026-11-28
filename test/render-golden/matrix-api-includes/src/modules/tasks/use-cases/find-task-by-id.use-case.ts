
import { Injectable, NotFoundException } from '@nestjs/common';
import { TaskService } from '../task.service';
import { TaskShapes, type TaskReadOptions, type TaskResultOfRead } from '../task.shapes';

@Injectable()
export class FindTaskByIdUseCase {
  constructor(private readonly service: TaskService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a task comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends TaskReadOptions = typeof TaskShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<TaskResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? TaskShapes.detailed) as never)) as unknown as
      | TaskResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`Task not found: ${id}`);
    }
    return entity;
  }
}
