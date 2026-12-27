/**
 * Which writes a service has (LAYER-3b), as a consumer meets them. Copied into the smoke project's `src/` and compiled
 * with it: every `@ts-expect-error` is a real compile error (`tsc` reports an unused one, so this can't go quiet).
 * The smoke also runs it: it composes the app, and needs no database.
 *
 * `membership` says `generate: { writes: false }` (identity's own YAML); `account`, `person` (a kind of `party`) and the
 * `account_tag` junction are the smoke's.
 */
import { composeApp } from './compose';
import type { App } from './generated/commands';
import { AccountService } from './modules/crm/accounts/account.service';
import type { AccountRepository } from './modules/crm/accounts/account.repository';
import { PersonService } from './modules/crm/people/person.service';
import { MembershipService } from './modules/identity/memberships/membership.service';
import type { MembershipRepository } from './modules/identity/memberships/membership.repository';
import { BaseService, type CreateInput, type IBaseRepository, type WrittenRow } from './shared/base-classes/base-service';

type Membership = Awaited<ReturnType<MembershipRepository['create']>>;

/** The app's own write on an entity that has none: the whole path, under a name that says what it does. */
export class JoinedMemberships extends MembershipService {
  join(input: CreateInput<MembershipRepository>): Promise<Membership> {
    return this.createRow(input);
  }
}

/** A kind's row is flat: a column of the base goes in, and comes back. */
export class GuestPeople extends PersonService {
  async addGuest(firstName: string): Promise<string> {
    const guest = await this.createRow({ firstName, displayName: firstName });
    return guest.displayName;
  }

  async wrongColumn(): Promise<void> {
    // @ts-expect-error a column of neither table
    await this.createRow({ firstName: 'Ada', nickname: 'A' });
  }
}

/** An app pattern's service base that wraps a write, as `docs/CONSUMER-SETUP.md` shows it. */
export abstract class TrimmedService<TRepo extends IBaseRepository<TEntity>, TEntity> extends BaseService<TRepo, TEntity> {
  protected override async createRow(input: CreateInput<TRepo>, tx?: unknown): Promise<WrittenRow<TRepo>> {
    return super.createRow(input, tx);
  }

  /** What it extends has no public write to call. */
  protected async old(input: Partial<TEntity>): Promise<void> {
    // @ts-expect-error `BaseService` has no `create`
    await super.create(input);
  }
}

/** `createRow` keeps the repository's own type: it takes any part of the row. */
export class DraftAccounts extends AccountService {
  draft(input: CreateInput<AccountRepository>): Promise<unknown> {
    return this.createRow(input);
  }
}

export function typesHold(app: App): (() => unknown)[] {
  const { membership } = app.module('identity');
  const { account, person, junctions } = app.module('crm');
  const billing = app.module('billing');
  return [
    // @ts-expect-error a service with its writes off has no `create`
    () => membership.service.create({}),
    // @ts-expect-error …no `update`
    () => membership.service.update('id', {}),
    // @ts-expect-error …and no `delete`
    () => membership.service.delete('id'),
    // @ts-expect-error the body is for a subclass
    () => membership.service.createRow({}),
    // @ts-expect-error …so it can't stand in for a service that writes
    (): Pick<AccountService, 'delete'> => membership.service,
    // @ts-expect-error a junction's service attaches and detaches: it has no `create`
    () => junctions.accountTag.create({}),

    // Rows that are only ever added (`insert_only`): one can be added, and none changed or removed.
    () => billing.priceChange.service.create({ priceListId: 'id', entry: 1, note: 'opened' }),
    // @ts-expect-error …no `update`
    () => billing.priceChange.service.update('id', { note: 'x' }),
    // @ts-expect-error …no `delete`
    () => billing.priceChange.service.delete('id'),

    // Beside them, a service with its writes on.
    () => account.service.update('id', { name: 'Acme' }),
    () => account.service.delete('id'),
    () => person.service.create({ firstName: 'Ada', displayName: 'Ada' }),
    // @ts-expect-error a create without what the create request must have
    () => account.service.create({}),
    // @ts-expect-error …a kind's too: `displayName` is its base's
    () => person.service.create({ firstName: 'Ada' }),
  ];
}

/** …and when the app runs, the methods aren't there. */
function writesOffCheck(app: App): void {
  const has = (service: object) => ['create', 'update', 'delete'].filter((name) => name in service).join();
  const off = has(app.module('identity').membership.service);
  if (off !== '') throw new Error(`writes-off-check: membership's service should have no write, and has ${off}`);
  const added = has(app.module('billing').priceChange.service);
  if (added !== 'create') throw new Error(`writes-off-check: a service of rows that are only added should have create alone, and has '${added}'`);
  const on = has(app.module('crm').account.service);
  if (on !== 'create,update,delete') throw new Error(`writes-off-check: account's service should have all three writes, and has '${on}'`);
}

if (import.meta.main) {
  writesOffCheck(composeApp());
  console.log('writes-off-check: OK');
}
