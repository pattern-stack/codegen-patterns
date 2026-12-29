
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { FieldValueService } from '../field-value.service';
import type { field_values } from '../field-value.entity';
import type { FieldValueShapes, FieldValueReadOptions, FieldValueResultOfRead } from '../field-value.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListFieldValuesUseCase {
  constructor(private readonly service: FieldValueService) {}

  execute<R extends FieldValueReadOptions = typeof FieldValueShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof field_values> } = {},
  ): Promise<Page<FieldValueResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
