
import { Injectable } from '@nestjs/common';
import { FieldValueService } from '../field-value.service';
import type { FieldValueShapes, FieldValueReadOptions, FieldValueResultOfRead } from '../field-value.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindFieldValueByIdUseCase {
  constructor(private readonly service: FieldValueService) {}

  execute<R extends FieldValueReadOptions = typeof FieldValueShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<FieldValueResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
