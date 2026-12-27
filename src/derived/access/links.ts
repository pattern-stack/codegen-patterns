/**
 * The junctions' own services, and what each asks for (ACCESS-2c-2): a junction is no entity, and so has no permission and no
 * row in the table. The permissions are `requirementsFor`'s, as the lines their services start with are.
 */

import { junctionIdentity } from '../../emitters/relations/build-graph.js';
import type { RelationsEmitContext } from '../../emitters/relations/types.js';
import { requirementsFor, type LinkAsk } from './requirements.js';
import type { AccessLink } from './types.js';

/** Each way past once, as the permissions it takes together. */
export const waysOf = (asks: readonly LinkAsk[]): string[][] =>
	[...new Map(asks.map((ask) => [String(ask), [ask].flat()])).values()];

export function deriveLinks(relations: RelationsEmitContext): AccessLink[] {
	const requirements = requirementsFor(relations.definitions.values());
	return relations.junctions
		.map((junction): AccessLink => {
			const ends = [...junction.between];
			const writes = (['junction_attach', 'junction_detach', 'junction_set_primary'] as const).flatMap((kind) => requirements.ofLink(ends, kind));
			return { name: junctionIdentity(junction).name, ends, read: waysOf(requirements.ofLink(ends, 'junction_list')), write: waysOf(writes) };
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}
