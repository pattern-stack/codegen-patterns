
import { Injectable } from '@nestjs/common';
import { WorkspaceService } from '../workspace.service';
import type { WorkspaceShapes, WorkspaceReadOptions, WorkspaceResultOfRead } from '../workspace.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindWorkspaceByIdUseCase {
  constructor(private readonly service: WorkspaceService) {}

  execute<R extends WorkspaceReadOptions = typeof WorkspaceShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<WorkspaceResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
