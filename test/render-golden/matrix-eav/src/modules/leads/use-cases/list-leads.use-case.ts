
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { LeadService } from '../lead.service';
import type { leads } from '../lead.entity';
import type { LeadShapes, LeadReadOptions, LeadResultOfRead } from '../lead.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListLeadsUseCase {
  constructor(private readonly service: LeadService) {}

  execute<R extends LeadReadOptions = typeof LeadShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof leads> } = {},
  ): Promise<Page<LeadResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
