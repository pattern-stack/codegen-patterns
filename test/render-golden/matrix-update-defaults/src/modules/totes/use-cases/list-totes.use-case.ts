
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ToteService } from '../tote.service';
import type { totes } from '../tote.entity';
import type { ToteShapes, ToteReadOptions, ToteResultOfRead } from '../tote.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListTotesUseCase {
  constructor(private readonly service: ToteService) {}

  execute<R extends ToteReadOptions = typeof ToteShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof totes> } = {},
  ): Promise<Page<ToteResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
