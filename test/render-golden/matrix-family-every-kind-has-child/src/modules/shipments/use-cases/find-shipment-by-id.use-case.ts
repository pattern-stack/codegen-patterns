
import { Injectable } from '@nestjs/common';
import { ShipmentService } from '../shipment.service';
import type { ShipmentShapes, ShipmentReadOptions, ShipmentResultOfRead } from '../shipment.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindShipmentByIdUseCase {
  constructor(private readonly service: ShipmentService) {}

  execute<R extends ShipmentReadOptions = typeof ShipmentShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ShipmentResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
