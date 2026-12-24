/**
 * `generate.lifecycle_events: false` (LAYER-3): the derivation's one switch for an entity's lifecycle events, and the
 * class field the service prints from it. A family child follows its base: its snapshot is the flat row.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'yaml';

import { deriveSet, parsedSet, REPO_ROOT, type DefinitionSet } from './_inputs';
import { renderEntities } from './_render';
import { RENDER_MATRIX } from './_render-matrix';

type Definition = DefinitionSet['entities'][number];
const OFF = { generate: { lifecycle_events: false } };
const FIELD = 'protected override readonly emitLifecycleEvents = false;';

const family = (off: string | null): DefinitionSet => {
	const m = RENDER_MATRIX.find((c) => c.id === 'matrix-family-every-kind-has-child')!;
	return { junctions: [], entities: m.entities.map((d) => (d.entity.name === off ? { ...d, ...OFF } : d) as Definition) };
};
const serviceOf = (set: DefinitionSet, entity: string) =>
	[...renderEntities(set, [entity])].find(([file]) => file.endsWith('.service.ts'))![1];

describe('generate.lifecycle_events', () => {
	it('off: the surface says which declaration, and the service prints the field; the typed events are not touched', () => {
		const set = family('shipment');
		expect(deriveSet(set).get('shipment')!.lifecycleEventsDisabledBy).toEqual({
			doc: { kind: 'entity', name: 'shipment' },
			path: ['generate', 'lifecycle_events'],
		});
		expect(serviceOf(set, 'shipment')).toContain(FIELD);
	});

	it("a base's `false` is its children's too, named as the base's", () => {
		const set = family('shipment');
		expect(deriveSet(set).get('air_freight')!.lifecycleEventsDisabledBy?.doc.name).toBe('shipment');
		expect(serviceOf(set, 'air_freight')).toContain(`// shipment's YAML: \`generate.lifecycle_events: false\``);
		expect(serviceOf(set, 'air_freight')).toContain(FIELD);
	});

	it("a child's own `false` is not its base's", () => {
		const surfaces = deriveSet(family('air_freight'));
		expect(surfaces.get('air_freight')!.lifecycleEventsDisabledBy?.doc.name).toBe('air_freight');
		expect(surfaces.get('shipment')).not.toHaveProperty('lifecycleEventsDisabledBy');
		expect(surfaces.get('sea_freight')).not.toHaveProperty('lifecycleEventsDisabledBy');
	});

	it('on, or not written: no field, in raw YAML and as the schema parses it', () => {
		const set = family(null);
		for (const s of [set, parsedSet(set)]) {
			for (const surface of deriveSet(s).values()) expect(surface).not.toHaveProperty('lifecycleEventsDisabledBy');
		}
		expect(serviceOf(set, 'shipment')).not.toContain('emitLifecycleEvents');
	});

	it("the OAuth starter's connection has them off: its rows hold token ciphertexts, and an event would keep the old ones", () => {
		const connection = yaml.parse(
			readFileSync(join(REPO_ROOT, 'examples/auth-integrations/definitions/entities/connection.yaml'), 'utf8'),
		) as Definition;
		const set = { entities: [connection], junctions: [] };
		expect(deriveSet(set).get('connection')!.lifecycleEventsDisabledBy?.path).toEqual(['generate', 'lifecycle_events']);
		expect(serviceOf(set, 'connection')).toContain(FIELD);
	});
});
