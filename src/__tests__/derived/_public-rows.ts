/** `<generated>/public.ts` for a test's definition set, as the relations step writes it over a project's YAML. */
import { buildRelationGraph } from '../../emitters/relations/build-graph';
import { derivePublicRows, renderPublicRows } from '../../emitters/relations/emit-public';
import type { RelationsEmitContext } from '../../emitters/relations/types';
import type { DefinitionSet } from './_inputs';

export function publicRowsContext(set: DefinitionSet): RelationsEmitContext {
	const entities = set.entities.map((d) => d.entity as unknown as { name: string; plural: string });
	return {
		entities: entities.map((e) => ({ name: e.name, plural: e.plural })) as RelationsEmitContext['entities'],
		definitions: new Map(set.entities.map((d) => [d.entity.name, d])) as unknown as RelationsEmitContext['definitions'],
		junctions: set.junctions as RelationsEmitContext['junctions'],
		tenancyColumn: 'tenant_id',
		tablePrefix: '',
	};
}

export function publicRowsFile(set: DefinitionSet): string {
	const ctx = publicRowsContext(set);
	return renderPublicRows(derivePublicRows(ctx, buildRelationGraph(ctx)), '@shared/http/output');
}
