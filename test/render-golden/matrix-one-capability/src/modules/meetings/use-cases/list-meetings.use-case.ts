
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { MeetingService } from '../meeting.service';
import type { meetings } from '../meeting.entity';
import type { MeetingShapes, MeetingReadOptions, MeetingResultOfRead } from '../meeting.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListMeetingsUseCase {
  constructor(private readonly service: MeetingService) {}

  execute<R extends MeetingReadOptions = typeof MeetingShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof meetings> } = {},
  ): Promise<Page<MeetingResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
