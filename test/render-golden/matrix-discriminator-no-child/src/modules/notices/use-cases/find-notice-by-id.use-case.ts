
import { Injectable } from '@nestjs/common';
import { NoticeService } from '../notice.service';
import type { NoticeShapes, NoticeReadOptions, NoticeResultOfRead } from '../notice.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindNoticeByIdUseCase {
  constructor(private readonly service: NoticeService) {}

  execute<R extends NoticeReadOptions = typeof NoticeShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<NoticeResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
