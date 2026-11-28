
import { Injectable, NotFoundException } from '@nestjs/common';
import { LeadService } from '../lead.service';
import { LeadShapes, type LeadReadOptions, type LeadResultOfRead } from '../lead.shapes';

@Injectable()
export class FindLeadByIdUseCase {
  constructor(private readonly service: LeadService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a lead comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends LeadReadOptions = typeof LeadShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<LeadResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? LeadShapes.detailed) as never)) as unknown as
      | LeadResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`Lead not found: ${id}`);
    }
    return entity;
  }
}
