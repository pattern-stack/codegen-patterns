
import { Injectable } from '@nestjs/common';
import { MeetingService } from '../meeting.service';
import type { MeetingShapes, MeetingReadOptions, MeetingResultOfRead } from '../meeting.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindMeetingByIdUseCase {
  constructor(private readonly service: MeetingService) {}

  execute<R extends MeetingReadOptions = typeof MeetingShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<MeetingResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
