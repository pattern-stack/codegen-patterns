/**
 * Access usage (ACCESS-1, ADR-049 §4), as a consumer writes it: the generated permission catalog and the resolved
 * grants. Copied into the smoke project's `src/` and compiled with it, so every name below is what
 * `<generated>/permissions.ts` really exports, and every `@ts-expect-error` is a real compile error (`tsc` reports an
 * unused one, so this cannot rot into a no-op).
 *
 * The smoke points the scaffold's grant at the `billing` context, so `member` is granted what `invoice` has.
 */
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
type MemberGrant = (typeof ROLE_GRANTS)['member'][number];
export const changeInvoices: MemberGrant = 'invoice.update';
/** `owner` includes `admin` includes `member`, so it is granted the same. */
export const ownerChangesInvoices: (typeof ROLE_GRANTS)['owner'][number] = 'invoice.update';

// @ts-expect-error the grant covers the billing context only: `member` is not granted a crm permission.
export const changeAccounts: MemberGrant = 'account.update';

/** Every role has an entry, and every entry is a list of catalog permissions. */
export const grantCount = ROLES.map((role) => ROLE_GRANTS[role].length);
export const catalogSize = PERMISSIONS.length;
