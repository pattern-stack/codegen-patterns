
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { FieldDefinitionService } from '../field-definition.service';
import type { field_definitions } from '../field-definition.entity';
import type { FieldDefinitionShapes, FieldDefinitionReadOptions, FieldDefinitionResultOfRead } from '../field-definition.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListFieldDefinitionsUseCase {
  constructor(private readonly service: FieldDefinitionService) {}

  execute<R extends FieldDefinitionReadOptions = typeof FieldDefinitionShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof field_definitions> } = {},
  ): Promise<Page<FieldDefinitionResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
