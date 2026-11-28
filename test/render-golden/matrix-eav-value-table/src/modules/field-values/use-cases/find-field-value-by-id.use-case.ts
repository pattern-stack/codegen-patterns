
import { Injectable, NotFoundException } from '@nestjs/common';
import { FieldValueService } from '../field-value.service';
import { FieldValueShapes, type FieldValueReadOptions, type FieldValueResultOfRead } from '../field-value.shapes';

@Injectable()
export class FindFieldValueByIdUseCase {
  constructor(private readonly service: FieldValueService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a field_value comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends FieldValueReadOptions = typeof FieldValueShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<FieldValueResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? FieldValueShapes.detailed) as never)) as unknown as
      | FieldValueResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`FieldValue not found: ${id}`);
    }
    return entity;
  }
}
