/**
 * The facts both access schemas share (ADR-049 §4, ACCESS-1): how a name and a permission are written, and the two
 * "children" defaults. One owner each: `entity-definition.schema.ts` and `codegen-config.schema.ts` read them for
 * their `.regex(…)` and `.default(…)`, and `src/derived/access/` reads them for a block that is absent.
 *
 * Shipped and imported by the schemas, so it imports nothing.
 */

/** A snake_case name as written in YAML: an entity, a kind value, a field, an action, a role, a context. */
export const SNAKE_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

const snake = SNAKE_NAME_PATTERN.source.slice(1, -1);

/** A permission as written: `<entity>.<action>`, each half a snake_case name. */
export const PERMISSION_NAME_PATTERN = new RegExp(`^${snake}\\.${snake}$`);

/** A base's default (`access.grant_children_automatically` on the base): a grant on it covers its kinds. */
export const BASE_GRANTS_CHILDREN_BY_DEFAULT = true;

/** Whether a grant on this base covers its kinds: its `access.grant_children_automatically`, else the default. */
export function grantsItsKinds(base: { access?: { grant_children_automatically?: boolean } | null }): boolean {
	return base.access?.grant_children_automatically ?? BASE_GRANTS_CHILDREN_BY_DEFAULT;
}

/** A context's default (`contexts.<name>.grant_children_automatically`): a grant lists its entities. */
export const CONTEXT_GRANTS_CHILDREN_BY_DEFAULT = false;
