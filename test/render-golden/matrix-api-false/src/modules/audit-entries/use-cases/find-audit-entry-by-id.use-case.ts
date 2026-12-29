
import { Injectable } from '@nestjs/common';
import { AuditEntryService } from '../audit-entry.service';
import type { AuditEntryShapes, AuditEntryReadOptions, AuditEntryResultOfRead } from '../audit-entry.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindAuditEntryByIdUseCase {
  constructor(private readonly service: AuditEntryService) {}

  execute<R extends AuditEntryReadOptions = typeof AuditEntryShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<AuditEntryResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
