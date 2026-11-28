
import { Injectable, NotFoundException } from '@nestjs/common';
import { TicketService } from '../ticket.service';
import { TicketShapes, type TicketReadOptions, type TicketResultOfRead } from '../ticket.shapes';

@Injectable()
export class FindTicketByIdUseCase {
  constructor(private readonly service: TicketService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a ticket comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends TicketReadOptions = typeof TicketShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<TicketResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? TicketShapes.detailed) as never)) as unknown as
      | TicketResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`Ticket not found: ${id}`);
    }
    return entity;
  }
}
