
import { Injectable } from '@nestjs/common';
import { ProjectService } from '../project.service';
import type { ProjectShapes, ProjectReadOptions, ProjectResultOfRead } from '../project.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindProjectByIdUseCase {
  constructor(private readonly service: ProjectService) {}

  execute<R extends ProjectReadOptions = typeof ProjectShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ProjectResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
