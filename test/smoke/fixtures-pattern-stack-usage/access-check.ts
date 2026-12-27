/**
 * Access usage (ACCESS-1, ACCESS-2a, ADR-049 §4), as a consumer writes it: the generated permission catalog and the
 * resolved grants, and an app that asks for a permission. Copied into the smoke project's `src/` and compiled with it,
 * so every name below is what `<generated>/permissions.ts` really exports, and every `@ts-expect-error` is a real compile
 * error (`tsc` reports an unused one, so this cannot rot into a no-op). Run, it asks the composed app; it needs no
 * database.
 *
 * The smoke points the scaffold's grant at the `billing` context, so `member` is granted what `invoice` has.
 */
import { composeApp } from './compose';
import { Access } from './shared/access/index';
import { systemActor, type RequesterContext } from './shared/base-classes/tenant-context';
import { ForbiddenError } from './shared/errors';
import { DEFAULT_ROLE, PERMISSIONS, ROLE_GRANTS, ROLES, type Permission, type Role } from './generated/permissions';

/** A permission the catalog has. */
export const seeInvoices: Permission = 'invoice.read';

// @ts-expect-error an unknown permission is a compile error: `invoice` declares no `approve` action.
export const approveInvoices: Permission = 'invoice.approve';

// @ts-expect-error a part has no permission of its own: an invoice line is read with `invoice.read`.
export const seeLines: Permission = 'invoice_line.read';

/** The roles the config declares, and the one an actor with no role gets. */
export const everyRole: readonly Role[] = ROLES;
export const fallback: Role | null = DEFAULT_ROLE;

// @ts-expect-error a role the config does not declare.
export const visitor: Role = 'visitor';

/** The resolved table as data: `member` is granted `invoice.update` through the grant on the billing context. */
type MemberGrant = keyof (typeof ROLE_GRANTS)['member'];
export const changeInvoices: MemberGrant = 'invoice.update';
/** `owner` includes `admin` includes `member`, so it is granted the same. */
export const ownerChangesInvoices: keyof (typeof ROLE_GRANTS)['owner'] = 'invoice.update';
/** Each grant says which rows: every row of the tenant. */
export const everyInvoice: readonly ['tenant'] = ROLE_GRANTS.member['invoice.update'];

// @ts-expect-error the grant covers the billing context only: `member` is not granted a crm permission.
export const changeAccounts: MemberGrant = 'account.update';

/** Every role has an entry, and every entry's keys are catalog permissions. */
export const grantCount = ROLES.map((role) => Object.keys(ROLE_GRANTS[role]).length);
export const catalogSize = PERMISSIONS.length;

/**
 * A service that asks, the way generated ones will (ACCESS-2c): the base holds `access`, and a subclass narrows its type
 * to this app's permissions, with no constructor of its own. `declare` emits no field, so the base's stays.
 */
abstract class AsksBase {
  protected readonly access: Access<string> = new Access<string>();
  constructor(protected readonly invoices: string[]) {}
}
class InvoiceDesk extends AsksBase {
  declare protected readonly access: Access<Permission>;

  send(): string[] {
    this.access.require('invoice.update');
    return this.invoices;
  }
  renameAccount(): void {
    this.access.require('account.update');
  }
  approve(): void {
    // @ts-expect-error `invoice` declares no `approve` action, so asking for it does not compile.
    this.access.require('invoice.approve');
  }
}

const assert = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`access-check: ${what}`);
};

/** The composed app's own edge step, then the desk, as each actor. */
async function accessCheck(): Promise<void> {
  const access = composeApp().system('access');
  const desk = new InvoiceDesk(['INV-1']);
  const as = (requester: RequesterContext, fn: () => unknown) => access.runAs(requester, fn).catch((err: unknown) => err);

  const member = { userId: 'u', roles: ['member'] };
  assert(JSON.stringify(await as(member, () => desk.send())) === '["INV-1"]', 'a member may send invoices');
  const refused = await as(member, () => desk.renameAccount());
  assert(
    refused instanceof ForbiddenError && refused.code === 'not_granted' && refused.message.includes("account.update, which the role member doesn't have"),
    `a member may not rename an account: ${String(refused)}`,
  );
  // The app's own work has init's `system` role; a way in that names no role has the default one; no role is no grant.
  assert(Array.isArray(await as(systemActor('t'), () => desk.send())), 'the system actor may send invoices');
  assert(Array.isArray(await as({ userId: 'u' }, () => desk.send())), `an actor whose way in names no role has ${DEFAULT_ROLE}'s grants`);
  // In a workspace: with none named, whoever has no role is told to name one.
  assert((await as({ userId: 'u', tenantId: 't', roles: [] }, () => desk.send())) instanceof ForbiddenError, 'somebody with no role may not');
}

if (import.meta.main) {
  await accessCheck();
  console.log('access-check: OK');
}
