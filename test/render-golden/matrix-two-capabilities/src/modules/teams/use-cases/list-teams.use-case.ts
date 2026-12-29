
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { TeamService } from '../team.service';
import type { teams } from '../team.entity';
import type { TeamShapes, TeamReadOptions, TeamResultOfRead } from '../team.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListTeamsUseCase {
  constructor(private readonly service: TeamService) {}

  execute<R extends TeamReadOptions = typeof TeamShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof teams> } = {},
  ): Promise<Page<TeamResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
