
import { Injectable } from '@nestjs/common';
import { SeaFreightService } from '../sea-freight.service';
import type { SeaFreightInclude, SeaFreightNoInclude, SeaFreightFlat } from '../sea-freight.repository';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindSeaFreightByIdUseCase {
  constructor(private readonly service: SeaFreightService) {}

  execute<TWith extends SeaFreightInclude & { shipment?: never } = SeaFreightNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<SeaFreightFlat<TWith>> {
    return this.service.get(id, include);
  }
}
