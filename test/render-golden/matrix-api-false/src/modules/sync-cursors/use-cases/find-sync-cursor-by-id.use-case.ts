
import { Injectable } from '@nestjs/common';
import { SyncCursorService } from '../sync-cursor.service';
import type { SyncCursorShapes, SyncCursorReadOptions, SyncCursorResultOfRead } from '../sync-cursor.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindSyncCursorByIdUseCase {
  constructor(private readonly service: SyncCursorService) {}

  execute<R extends SyncCursorReadOptions = typeof SyncCursorShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<SyncCursorResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
