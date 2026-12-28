
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ShelfService } from '../shelf.service';
import type { shelves } from '../shelf.entity';
import type { ShelfShapes, ShelfReadOptions, ShelfResultOfRead } from '../shelf.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListShelvesUseCase {
  constructor(private readonly service: ShelfService) {}

  execute<R extends ShelfReadOptions = typeof ShelfShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof shelves> } = {},
  ): Promise<Page<ShelfResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
