
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { BinService } from '../bin.service';
import type { bins } from '../bin.entity';
import type { BinFlat, BinInclude, BinNoInclude } from '../bin.repository';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListBinsUseCase {
  constructor(private readonly service: BinService) {}

  execute<TWith extends BinInclude & { tote?: never } = BinNoInclude>(
    listQuery?: ListQuery,
    listOptions: { include?: TWith; where?: RowFilter<typeof bins> } = {},
  ): Promise<Page<BinFlat<TWith>>> {
    return this.service.page(listQuery, listOptions);
  }
}
