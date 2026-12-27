
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { AirFreightService } from '../air-freight.service';
import type { air_freights } from '../air-freight.entity';
import type { AirFreightFlat, AirFreightInclude, AirFreightNoInclude } from '../air-freight.repository';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListAirFreightsUseCase {
  constructor(private readonly service: AirFreightService) {}

  execute<TWith extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude>(
    listQuery?: ListQuery,
    listOptions: { include?: TWith; where?: RowFilter<typeof air_freights> } = {},
  ): Promise<Page<AirFreightFlat<TWith>>> {
    return this.service.page(listQuery, listOptions);
  }
}
