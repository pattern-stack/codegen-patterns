
import { Injectable } from '@nestjs/common';
import { TeamService } from '../team.service';
import type { TeamShapes, TeamReadOptions, TeamResultOfRead } from '../team.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindTeamByIdUseCase {
  constructor(private readonly service: TeamService) {}

  execute<R extends TeamReadOptions = typeof TeamShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<TeamResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
