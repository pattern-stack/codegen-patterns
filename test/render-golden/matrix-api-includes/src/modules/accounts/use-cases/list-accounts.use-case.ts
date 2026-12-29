
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { AccountService } from '../account.service';
import type { accounts } from '../account.entity';
import type { AccountShapes, AccountReadOptions, AccountResultOfRead } from '../account.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListAccountsUseCase {
  constructor(private readonly service: AccountService) {}

  execute<R extends AccountReadOptions = typeof AccountShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof accounts> } = {},
  ): Promise<Page<AccountResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
