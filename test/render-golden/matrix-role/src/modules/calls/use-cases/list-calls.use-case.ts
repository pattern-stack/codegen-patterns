
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { CallService } from '../call.service';
import type { calls } from '../call.entity';
import type { CallShapes, CallReadOptions, CallResultOfRead } from '../call.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListCallsUseCase {
  constructor(private readonly service: CallService) {}

  execute<R extends CallReadOptions = typeof CallShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof calls> } = {},
  ): Promise<Page<CallResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
