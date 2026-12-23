
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { CrateService } from '../crate.service';
import type { crates } from '../crate.entity';
import type { CrateFlat, CrateInclude, CrateNoInclude } from '../crate.repository';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListCratesUseCase {
  constructor(private readonly service: CrateService) {}

  execute<TWith extends CrateInclude & { parcel?: never } = CrateNoInclude>(
    listQuery?: ListQuery,
    listOptions: { include?: TWith; where?: RowFilter<typeof crates> } = {},
  ): Promise<Page<CrateFlat<TWith>>> {
    return this.service.page(listQuery, listOptions);
  }
}
