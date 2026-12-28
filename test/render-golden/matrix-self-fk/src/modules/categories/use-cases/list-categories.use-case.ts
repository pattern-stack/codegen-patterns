
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { CategoryService } from '../category.service';
import type { categories } from '../category.entity';
import type { CategoryShapes, CategoryReadOptions, CategoryResultOfRead } from '../category.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListCategoriesUseCase {
  constructor(private readonly service: CategoryService) {}

  execute<R extends CategoryReadOptions = typeof CategoryShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof categories> } = {},
  ): Promise<Page<CategoryResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
