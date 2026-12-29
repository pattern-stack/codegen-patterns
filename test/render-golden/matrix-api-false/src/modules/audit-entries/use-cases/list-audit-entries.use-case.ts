
import { Injectable } from '@nestjs/common';
import type { ListQuery, Page } from '@shared/http/page';
import type { RowFilter } from '@shared/base-classes/base-repository';
import { AuditEntryService } from '../audit-entry.service';
import type { audit_entries } from '../audit-entry.entity';
import type { AuditEntryShapes, AuditEntryReadOptions, AuditEntryResultOfRead } from '../audit-entry.shapes';

/** One line (LAYER-2): the service's `page` owns the default shape, the paging, the sort and the count. */
@Injectable()
export class ListAuditEntriesUseCase {
  constructor(private readonly service: AuditEntryService) {}

  execute<R extends AuditEntryReadOptions = typeof AuditEntryShapes.http.summary>(
    listQuery?: ListQuery,
    listOptions: { read?: R; where?: RowFilter<typeof audit_entries> } = {},
  ): Promise<Page<AuditEntryResultOfRead<R>>> {
    return this.service.page(listQuery, listOptions);
  }
}
