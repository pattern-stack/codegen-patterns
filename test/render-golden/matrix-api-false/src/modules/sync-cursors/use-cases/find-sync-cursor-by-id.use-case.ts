
import { Injectable, NotFoundException } from '@nestjs/common';
import { SyncCursorService } from '../sync-cursor.service';
import { SyncCursorShapes, type SyncCursorReadOptions, type SyncCursorResultOfRead } from '../sync-cursor.shapes';

@Injectable()
export class FindSyncCursorByIdUseCase {
  constructor(private readonly service: SyncCursorService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a sync_cursor comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends SyncCursorReadOptions = typeof SyncCursorShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<SyncCursorResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? SyncCursorShapes.detailed) as never)) as unknown as
      | SyncCursorResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`SyncCursor not found: ${id}`);
    }
    return entity;
  }
}
