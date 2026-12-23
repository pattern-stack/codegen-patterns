/**
 * The typed events a generated service publishes (EVT-7's `emits:`, LAYER-3): rendered services, held to the derivation.
 *
 * - One row of `typedWriteEvents` per write event `emits:` names, whatever kind of entity it is and whatever its
 *   `generate:` says; none for an event that is no write's. Key and event name both are read back from the source.
 * - #814: in package mode the TypedEventBus class is imported from the project's generated bus, never from the package
 *   barrel (which exports the token only); vendored output keeps its single combined line.
 * - `tsc` over the shipped types: a payload that isn't the declared event's, and an event nobody declared, are errors.
 */

import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { deriveSet, REPO_ROOT, type DefinitionSet } from '../derived/_inputs';
import { RENDER_MATRIX } from '../derived/_render-matrix';
import { renderEntities } from '../derived/_render';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from '../backend/_entity-lookup';
import { runPinned } from '../_pinned-tools';

type Definition = DefinitionSet['entities'][number];

/** A definition whose writes publish `ops`, each event carrying the row's id and one of its fields. */
function emitting(definition: Definition, ops: readonly string[], field: string, extra: Record<string, unknown> = {}): Definition {
	const name = definition.entity.name;
	const events = [...ops, 'merged'].map((op) => ({ name: `${name}_${op}`, body: { [`${name}_id`]: 'uuid', [field]: 'string' } }));
	return { ...definition, ...extra, emits: events.map((e) => e.name), events } as unknown as Definition;
}

const matrix = (id: string) => RENDER_MATRIX.find((c) => c.id === id)!;
const withEmits = (id: string, entity: string, ops: readonly string[], field: string, extra?: Record<string, unknown>) => {
	const m = matrix(id);
	return {
		entity,
		ops,
		set: { junctions: [...m.junctions], entities: m.entities.map((d) => (d.entity.name === entity ? emitting(d, ops, field, extra) : d)) },
	};
};

/** Every kind of entity a row is printed for, and one that publishes nothing. */
const CASES = {
	'a plain entity': withEmits('matrix-role', 'contact', ['created', 'updated', 'deleted'], 'email'),
	'one write only': withEmits('matrix-role', 'contact', ['updated'], 'email'),
	'a family child, whose payload reads a column of its base': withEmits('matrix-family-every-kind-has-child', 'air_freight', ['created', 'deleted'], 'weight'),
	'an EAV entity': withEmits('matrix-eav', matrix('matrix-eav').subjects[0]!, ['created', 'updated'], 'name'),
	'an entity with its writes off': withEmits('matrix-writes-false', matrix('matrix-writes-false').subjects[0]!, ['created', 'deleted'], 'title'),
	'rows that are only ever added': withEmits('matrix-role', 'contact', ['created'], 'email', { insert_only: true }),
	'an entity whose only event is no write’s': withEmits('matrix-role', 'contact', [], 'email'),
};

/** The rows of a rendered service's table, read back from its source: the key, and the event it publishes. */
function printedRows(service: string): { write: string; event: string }[] {
	const table = /typedWriteEvents: TypedWriteEvents<\w+> = \{\n([\s\S]*?)\n {2}\};/.exec(service)?.[1] ?? '';
	return [...table.matchAll(/^ {4}(\w+): \(entity, options(?:, actorId)?\) =>\n {6}this\.typedEvents\.publish\(\n {8}'(\w+)',\n {8}entity\.id,/gm)].map(
		([, write, event]) => ({ write: write!, event: event! }),
	);
}

const serviceOf = (files: Map<string, string>) => [...files].find(([file]) => /\/[\w-]+\.service\.ts$/.test(file))![1];

describe("a service prints one row per write event `emits:` names", () => {
	for (const [title, { entity, ops, set }] of Object.entries(CASES)) {
		it(title, () => {
			const service = serviceOf(renderEntities(set, [entity]));
			const rows = printedRows(service);
			expect(rows).toEqual(ops.map((op) => ({ write: op, event: `${entity}_${op}` })));
			// …and that is what the surface says it publishes.
			expect(rows).toEqual(deriveSet(set).get(entity)!.service.publishes.map(({ write, event }) => ({ write, event })));
			expect(service.includes('TYPED_EVENT_BUS')).toBe(ops.length > 0);
			expect(service).not.toContain('_merged');
		});
	}

	it('a use case publishes nothing: the write is its service’s', () => {
		for (const { entity, set } of Object.values(CASES)) {
			for (const [file, text] of renderEntities(set, [entity])) {
				if (file.includes('/use-cases/')) expect(text).not.toMatch(/typedEvents|TYPED_EVENT_BUS|EVENT_BUS/);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// #814 — the TypedEventBus class comes from the project's generated bus
// ---------------------------------------------------------------------------

describe('#814 — the TypedEventBus import', () => {
	const { set } = CASES['a plain entity'];
	const definition = set.entities.find((d) => d.entity.name === 'contact')!;
	const importOf = (base: Record<string, unknown>, entity: Record<string, unknown> = {}) =>
		buildBackendLocals({ ...definition, entity: { ...definition.entity, ...entity } }, withEntities(base)).typedEventBusImport;

	it('vendored: one combined line from the barrel, no second import', () => {
		const service = serviceOf(renderEntities(set, ['contact']));
		expect(service).toContain("import { TYPED_EVENT_BUS, TypedEventBus } from '@shared/subsystems/events';");
		expect(service.match(/import (type )?\{[^}]*TypedEventBus[^}]*\}/g)).toHaveLength(1);
	});

	it('package mode: the generated bus, by a path that follows modules_dir, context and generated', () => {
		expect(importOf({ runtimeMode: 'package' })).toBe('../../generated/events/bus');
		expect(
			importOf(
				{ runtimeMode: 'package', modulesDir: 'apps/backend/src/domain', generatedDir: 'apps/backend/src/codegen' },
				{ context: 'accounting' },
			),
		).toBe('../../../codegen/events/bus');
	});
});

// ---------------------------------------------------------------------------
// The compiler holds a row to its declared event
// ---------------------------------------------------------------------------

const TMP = path.join(REPO_ROOT, 'test', 'tmp', 'typed-write-events-tsc');
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** `tsc` over one file that uses the shipped `TypedWriteEvents` and the bundled bus, whose registry has `contact_created`. */
function typecheck(row: string): string {
	fs.mkdirSync(TMP, { recursive: true });
	const dir = fs.mkdtempSync(path.join(TMP, 'case-'));
	fs.writeFileSync(
		path.join(dir, 'service.ts'),
		`import type { TypedWriteEvents } from '../../../../runtime/base-classes/base-service';
import type { TypedEventBus } from '../../../../runtime/subsystems/events/generated/bus';
declare const typedEvents: TypedEventBus;
interface Contact { id: string; accountId: string | null }
interface Flat extends Contact { ofTheBase: string }
abstract class Base { protected readonly typedWriteEvents: TypedWriteEvents<Contact> = {}; }
export class Service extends Base {
  protected override readonly typedWriteEvents: TypedWriteEvents<Flat> = { ${row} };
}
`,
	);
	fs.writeFileSync(
		path.join(dir, 'tsconfig.json'),
		JSON.stringify({ extends: '../../../../tsconfig.build.json', compilerOptions: { noEmit: true, declaration: false, sourceMap: false }, include: ['service.ts'], exclude: [] }),
	);
	const { code, output } = runPinned('tsc', ['-p', dir], { cwd: REPO_ROOT });
	// Killed or never started: no error it printed, and no pass.
	if (code === null) throw new Error(`tsc did not run: ${output}`);
	return output
		.split('\n')
		.filter((line) => line.includes('error TS'))
		.map((line) => /error (TS\d+)/.exec(line)![1])
		.join(' ');
}

describe('tsc holds each row to the event it publishes', () => {
	// A `tsc` run each: over bun's five seconds on a busy machine.
	const TSC_TIMEOUT = 60_000;
	const row = (event: string, payload: string) =>
		`created: (entity, options, actorId) => typedEvents.publish('${event}', entity.id, ${payload}, options)`;
	const GOOD = "{ accountId: entity.accountId, contactId: entity.ofTheBase, createdBy: actorId ?? 'system' }";

	it('the declared payload compiles, read from a family child’s flat row', () => {
		expect(typecheck(row('contact_created', GOOD))).toBe('');
	}, TSC_TIMEOUT);
	it('a field of the wrong type does not', () => {
		expect(typecheck(row('contact_created', GOOD.replace('entity.ofTheBase', '5')))).toBe('TS2322');
	}, TSC_TIMEOUT);
	it('a null the event does not allow does not', () => {
		expect(typecheck(row('contact_created', GOOD.replace(" ?? 'system'", '')))).toBe('TS2322');
	}, TSC_TIMEOUT);
	it('an event nobody declared does not', () => {
		expect(typecheck(row('contact_nope', GOOD))).toBe('TS2345');
	}, TSC_TIMEOUT);
});
