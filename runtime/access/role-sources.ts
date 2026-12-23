/**
 * Where roles come from (ADR-049 §4, ACCESS-2a): the port, and one row per source in `ROLE_SOURCES`. Only the edge step
 * (`grant-resolver.ts`) asks one, once per requester, so a source may read a database.
 */
import type { Grants, RoleSourceName, RowLevel } from './names';

export interface RoleSource {
  /**
   * Every role declared in this tenant, and what each holds. The maps are shared between requests: never write to one,
   * and return a new one when a role changes.
   */
  rolesIn(tenantId: string | null | undefined): ReadonlyMap<string, Grants> | Promise<ReadonlyMap<string, Grants>>;
}

/** Role → permission → levels: `ROLE_GRANTS` in `<generated>/permissions.ts`. */
export type RoleGrants = Readonly<Record<string, Readonly<Record<string, readonly RowLevel[]>>>>;

/** The rows. Adding a source is adding a name in `names.ts` and its row here. */
export const ROLE_SOURCES: Readonly<Record<RoleSourceName, (grants: RoleGrants) => RoleSource>> = {
  // The `access:` block, resolved at generation. Maps, so a role a token calls `constructor` is not declared rather than
  // inherited from an object. The same in every tenant.
  config: (grants) => {
    const roles = new Map(
      Object.entries(grants).map(([role, held]): [string, Grants] => [
        role,
        new Map(Object.entries(held).map(([permission, levels]) => [permission, new Set(levels)])),
      ]),
    );
    return { rolesIn: () => roles };
  },
};
