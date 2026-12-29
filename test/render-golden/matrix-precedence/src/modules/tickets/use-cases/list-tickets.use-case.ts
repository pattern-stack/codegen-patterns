
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { TicketService } from '../ticket.service';
import type { tickets } from '../ticket.entity';
import type { TicketShapes, TicketReadOptions, TicketResultOfRead } from '../ticket.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListTicketsUseCase {
  constructor(private readonly service: TicketService) {}

  execute<R extends TicketReadOptions = typeof TicketShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof tickets> } = {},
  ): Promise<Page<TicketResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
