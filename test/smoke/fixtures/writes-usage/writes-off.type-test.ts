/**
 * Which writes a generated Nest service has (LAYER-3b), under the consumer's compiler. `audit_entry` says `generate: {
 * writes: false }` and has a natural key; `account` has its writes. Copied into the smoke project's `src/`: `tsc` reports
 * an unused `@ts-expect-error`, so this can't go quiet.
 */
import type { DrizzleTx } from '@shared/types/drizzle';
import { AuditEntryService } from './modules/audit-entries/audit-entry.service';
import type { AuditEntryRepository } from './modules/audit-entries/audit-entry.repository';
import type { AuditEntry } from './modules/audit-entries/audit-entry.entity';
import type { AccountService } from './modules/accounts/account.service';
import { MeetingService } from './modules/meetings/meeting.service';

/** The app's own writes: a service with its writes off keeps their bodies, and its repository keeps the upsert. */
export class AuditTrail extends AuditEntryService {
  record(source: string, message: string): Promise<AuditEntry> {
    return this.createRow({ source, message });
  }

  recordOnce(input: Parameters<AuditEntryRepository['upsertByNaturalKey']>[0], tx?: DrizzleTx) {
    return this.writing(tx, async (handle) => {
      const result = await this.repository.upsertByNaturalKey(input, handle);
      await this.emitUpserted(result.row, result.created, result.created, handle);
      return result;
    });
  }
}

/** A kind's row is flat: a column of the base goes in, and comes back. */
export class ImportedMeetings extends MeetingService {
  async importOne(title: string): Promise<Date> {
    const meeting = await this.createRow({ title, startsAt: new Date(), occurredAt: new Date() });
    return meeting.occurredAt;
  }
}

export function typesHold(audit: AuditEntryService, accounts: AccountService): (() => unknown)[] {
  return [
    // @ts-expect-error a service with its writes off has no `create`
    () => audit.create({}),
    // @ts-expect-error …no `update`
    () => audit.update('id', {}),
    // @ts-expect-error …no `delete`
    () => audit.delete('id'),
    // @ts-expect-error …and no upsert, which is a create and an update at once
    () => audit.upsertByNaturalKey({}),
    // @ts-expect-error the body is for a subclass
    () => audit.createRow({}),
    () => accounts.delete('id'),
    // @ts-expect-error a create without what the create request must have
    () => accounts.create({}),
  ];
}
