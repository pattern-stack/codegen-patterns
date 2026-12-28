
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ParcelService } from '../parcel.service';
import type { parcels } from '../parcel.entity';
import type { ParcelShapes, ParcelReadOptions, ParcelResultOfRead } from '../parcel.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListParcelsUseCase {
  constructor(private readonly service: ParcelService) {}

  execute<R extends ParcelReadOptions = typeof ParcelShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof parcels> } = {},
  ): Promise<Page<ParcelResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
