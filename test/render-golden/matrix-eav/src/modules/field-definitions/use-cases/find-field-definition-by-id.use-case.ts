
import { Injectable } from '@nestjs/common';
import { FieldDefinitionService } from '../field-definition.service';
import type { FieldDefinitionShapes, FieldDefinitionReadOptions, FieldDefinitionResultOfRead } from '../field-definition.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindFieldDefinitionByIdUseCase {
  constructor(private readonly service: FieldDefinitionService) {}

  execute<R extends FieldDefinitionReadOptions = typeof FieldDefinitionShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<FieldDefinitionResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
