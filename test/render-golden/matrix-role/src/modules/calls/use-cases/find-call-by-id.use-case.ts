
import { Injectable } from '@nestjs/common';
import { CallService } from '../call.service';
import type { CallShapes, CallReadOptions, CallResultOfRead } from '../call.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindCallByIdUseCase {
  constructor(private readonly service: CallService) {}

  execute<R extends CallReadOptions = typeof CallShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<CallResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
