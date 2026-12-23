
import { Module } from '@nestjs/common';
import { DatabaseModule } from '@shared/database/database.module';

import { AuditEntryRepository } from './audit-entry.repository';
import { AuditEntryService } from './audit-entry.service';
import { FindAuditEntryByIdUseCase } from './use-cases/find-audit-entry-by-id.use-case';
import { ListAuditEntriesUseCase } from './use-cases/list-audit-entries.use-case';
import { CreateAuditEntryUseCase } from './use-cases/create-audit-entry.use-case';
import { UpdateAuditEntryUseCase } from './use-cases/update-audit-entry.use-case';
import { DeleteAuditEntryUseCase } from './use-cases/delete-audit-entry.use-case';

@Module({
  imports: [
    DatabaseModule,
    // TODO: Add subsystem modules as needed (EventsSubsystemModule, IntegrationsSubsystemModule, etc.)
  ],
  controllers: [],
  providers: [
    AuditEntryRepository,
    AuditEntryService,
    FindAuditEntryByIdUseCase,
    ListAuditEntriesUseCase,
    CreateAuditEntryUseCase,
    UpdateAuditEntryUseCase,
    DeleteAuditEntryUseCase,
  ],
  // ADR-002 (revised): the service is the public API; the repository is ALSO
  // exported so sibling modules that compose this entity cross-module (junction
  // `.list()`, EAV value→definition resolution) inject the home-module instance
  // — the only place the repo's own deps are wired (e.g. an EAV entity's repo
  // injects FieldValueService for the #374 integration dual-write tx). Local-providing
  // such a repo elsewhere can't satisfy those deps. Use-case internals stay unexported.
  exports: [AuditEntryService, AuditEntryRepository],
})
export class AuditEntriesModule {}
