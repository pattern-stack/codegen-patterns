
import { Injectable } from '@nestjs/common';
import { ParcelService } from '../parcel.service';
import type { ParcelShapes, ParcelReadOptions, ParcelResultOfRead } from '../parcel.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindParcelByIdUseCase {
  constructor(private readonly service: ParcelService) {}

  execute<R extends ParcelReadOptions = typeof ParcelShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ParcelResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
