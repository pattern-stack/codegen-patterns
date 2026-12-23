
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { SeaFreightService } from '../sea-freight.service';
import type { sea_freights } from '../sea-freight.entity';
import type { SeaFreightFlat, SeaFreightInclude, SeaFreightNoInclude } from '../sea-freight.repository';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListSeaFreightsUseCase {
  constructor(private readonly service: SeaFreightService) {}

  execute<TWith extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude>(
    listQuery?: ListQuery,
    listOptions: { include?: TWith; where?: RowFilter<typeof sea_freights> } = {},
  ): Promise<Page<SeaFreightFlat<TWith>>> {
    return this.service.page(listQuery, listOptions);
  }
}
