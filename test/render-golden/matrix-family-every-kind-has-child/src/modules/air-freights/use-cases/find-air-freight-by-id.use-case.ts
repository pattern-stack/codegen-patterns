
import { Injectable } from '@nestjs/common';
import { AirFreightService } from '../air-freight.service';
import type { AirFreightInclude, AirFreightNoInclude, AirFreightFlat } from '../air-freight.repository';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindAirFreightByIdUseCase {
  constructor(private readonly service: AirFreightService) {}

  execute<TWith extends AirFreightInclude & { shipment?: never } = AirFreightNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<AirFreightFlat<TWith>> {
    return this.service.get(id, include);
  }
}
