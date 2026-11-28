
import { Injectable, NotFoundException } from '@nestjs/common';
import { FieldDefinitionService } from '../field-definition.service';
import { FieldDefinitionShapes, type FieldDefinitionReadOptions, type FieldDefinitionResultOfRead } from '../field-definition.shapes';

@Injectable()
export class FindFieldDefinitionByIdUseCase {
  constructor(private readonly service: FieldDefinitionService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a field_definition comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends FieldDefinitionReadOptions = typeof FieldDefinitionShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<FieldDefinitionResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? FieldDefinitionShapes.detailed) as never)) as unknown as
      | FieldDefinitionResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`FieldDefinition not found: ${id}`);
    }
    return entity;
  }
}
