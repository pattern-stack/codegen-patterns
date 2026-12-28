
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ContactService } from '../contact.service';
import type { contacts } from '../contact.entity';
import type { ContactShapes, ContactReadOptions, ContactResultOfRead } from '../contact.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListContactsUseCase {
  constructor(private readonly service: ContactService) {}

  execute<R extends ContactReadOptions = typeof ContactShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof contacts> } = {},
  ): Promise<Page<ContactResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
