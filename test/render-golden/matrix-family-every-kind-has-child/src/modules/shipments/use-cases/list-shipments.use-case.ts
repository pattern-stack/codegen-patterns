
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { ShipmentService } from '../shipment.service';
import type { shipments } from '../shipment.entity';
import type { ShipmentShapes, ShipmentReadOptions, ShipmentResultOfRead } from '../shipment.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListShipmentsUseCase {
  constructor(private readonly service: ShipmentService) {}

  execute<R extends ShipmentReadOptions = typeof ShipmentShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof shipments> } = {},
  ): Promise<Page<ShipmentResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
