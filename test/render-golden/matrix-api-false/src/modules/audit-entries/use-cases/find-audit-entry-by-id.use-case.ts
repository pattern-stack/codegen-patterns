
import { Injectable, NotFoundException } from '@nestjs/common';
import { AuditEntryService } from '../audit-entry.service';
import { AuditEntryShapes, type AuditEntryReadOptions, type AuditEntryResultOfRead } from '../audit-entry.shapes';

@Injectable()
export class FindAuditEntryByIdUseCase {
  constructor(private readonly service: AuditEntryService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a audit_entry comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends AuditEntryReadOptions = typeof AuditEntryShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<AuditEntryResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? AuditEntryShapes.detailed) as never)) as unknown as
      | AuditEntryResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`AuditEntry not found: ${id}`);
    }
    return entity;
  }
}
