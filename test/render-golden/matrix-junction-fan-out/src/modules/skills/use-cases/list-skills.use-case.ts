
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { SkillService } from '../skill.service';
import type { skills } from '../skill.entity';
import type { SkillShapes, SkillReadOptions, SkillResultOfRead } from '../skill.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListSkillsUseCase {
  constructor(private readonly service: SkillService) {}

  execute<R extends SkillReadOptions = typeof SkillShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof skills> } = {},
  ): Promise<Page<SkillResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
