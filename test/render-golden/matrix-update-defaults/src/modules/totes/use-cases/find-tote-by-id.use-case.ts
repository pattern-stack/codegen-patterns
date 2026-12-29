
import { Injectable } from '@nestjs/common';
import { ToteService } from '../tote.service';
import type { ToteShapes, ToteReadOptions, ToteResultOfRead } from '../tote.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindToteByIdUseCase {
  constructor(private readonly service: ToteService) {}

  execute<R extends ToteReadOptions = typeof ToteShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<ToteResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
