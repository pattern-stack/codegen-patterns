
import { Injectable } from '@nestjs/common';
import { ShelfService } from '../shelf.service';
import type { ShelfShapes, ShelfReadOptions, ShelfResultOfRead } from '../shelf.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindShelfByIdUseCase {
  constructor(private readonly service: ShelfService) {}

  execute<R extends ShelfReadOptions = typeof ShelfShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ShelfResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
