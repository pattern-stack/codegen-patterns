
import { Injectable } from '@nestjs/common';
import { TicketService } from '../ticket.service';
import type { TicketShapes, TicketReadOptions, TicketResultOfRead } from '../ticket.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindTicketByIdUseCase {
  constructor(private readonly service: TicketService) {}

  execute<R extends TicketReadOptions = typeof TicketShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<TicketResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
