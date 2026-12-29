
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { NoticeService } from '../notice.service';
import type { notices } from '../notice.entity';
import type { NoticeShapes, NoticeReadOptions, NoticeResultOfRead } from '../notice.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListNoticesUseCase {
  constructor(private readonly service: NoticeService) {}

  execute<R extends NoticeReadOptions = typeof NoticeShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof notices> } = {},
  ): Promise<Page<NoticeResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
