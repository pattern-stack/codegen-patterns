/**
 * Who sees a row by writing it (ACCESS-2c-2): an update answers with the whole row, defaults and derived columns too, so a role with
 * `invoice.update` and not `invoice.read` reads any invoice whose id it knows, by an update that changes nothing. The
 * check stays on the operation that was called; this says which roles that is.
 *
 * Which operations: what the API surface says a writing method `returns`. A capability's own method answers with whatever its
 * author wrote (`forwarded`), so it is not named, and a link's `attach` answers with the link, which is no entity's row.
 */

import { ACTIONS, actionsGatingService } from '../../access/actions.js';
import type { ProjectApiSurface, Shape } from '../api/types.js';
import { readPermissionsOf } from './catalog.js';
import type { AccessTable, PermissionCatalog, ShownByWriting } from './types.js';

const ROWS: readonly Shape[] = ['one', 'many', 'swap'];

export function deriveShownByWriting(surface: ProjectApiSurface, catalog: PermissionCatalog, table: AccessTable): ShownByWriting[] {
	return catalog.entities.flatMap(({ name: entity, children }) => {
		const read = readPermissionsOf(catalog, entity);
		const writes = surface.entities[entity]!.service.methods
			.filter((m) => ROWS.includes(m.returns) && m.delegatesTo?.entity === entity && actionsGatingService(m).some((a) => ACTIONS[a].writes))
			.map(({ name }) => {
				const { requires } = catalog.requirements.find((r) => r.entity === entity && r.layer === 'service' && r.name === name)!;
				const asks = requires.filter((q) => q.onRowKind === undefined).map((q) => q.permission);
				// What a row of each kind asks for besides. One kind's rows are enough to be named for, and a kind with no table asks for
				// nothing more: a base has one, unless its kinds having tables took its `create` away.
				const kinds = children.map((kind) => requires.filter((q) => q.onRowKind?.entity === kind).map((q) => q.permission));
				const ways = surface.entities[entity]!.createDisabledBy === undefined ? [asks] : kinds.map((more) => [...asks, ...more]);
				return { name, ways };
			});
		return table.roles.flatMap(({ name: role, permissions }) => {
			const lacks = read.filter((p) => !permissions.includes(p));
			const by = writes.filter((w) => w.ways.some((asks) => asks.every((p) => permissions.includes(p)))).map((w) => w.name);
			if (lacks.length === 0 || by.length === 0) return [];
			return [{ entity, role, by, lacks, label: `${role} has no ${lacks.join(' or ')}, and gets the whole row back from ${by.join(', ')}` }];
		});
	});
}
