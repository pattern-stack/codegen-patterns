/**
 * The link pass's delegate rule (ADR-046, PLAN §4.3 step 2, decision D4).
 *
 * Every `delegatesTo` must resolve to a method the target's surface lists, emitted or inherited. Each case is one the
 * pre-flight ran through `entity new` + `tsc` (`.ai-docs/stacks/api-surface-model/d4-preflight/`): every warning here
 * is a project whose generated service does not compile, and every control compiles. A warning, not an error (Q5).
 *
 * The second rule this file held (F7: a to-many relation method must reach an FK finder) went with the relation
 * methods themselves (LAYER-1); the last case holds that a `has_many` now derives no service method at all.
 */

import { describe, expect, it } from 'bun:test';

import type { EntityDefinitionInput } from '../../derived/api/entity';
import { checkDelegate, delegateWarnings } from '../../derived/api/project';
import { baselineSet } from './_inputs';
import { deriveProjectFromSet } from './_project';

const def = (d: Record<string, unknown>): EntityDefinitionInput => d as unknown as EntityDefinitionInput;

// ── D4: an EAV value table whose pattern does not supply findByEntityIdAndType ──
const fieldDefinition = def({
	entity: { name: 'field_definition', plural: 'field_definitions' },
	fields: {
		entity_type: { type: 'string', required: true },
		key: { type: 'string', required: true },
	},
	behaviors: ['timestamps'],
});

const fieldValue = (pattern: string | undefined) =>
	def({
		entity: { name: 'field_value', plural: 'field_values', ...(pattern ? { pattern } : {}) },
		eav_value_table: true,
		eav_definition_table: 'field_definition',
		fields: {
			entity_type: { type: 'string', required: true },
			entity_id: { type: 'uuid', required: true },
			field_definition_id: { type: 'uuid', required: true },
			user_id: { type: 'uuid', required: true },
			value: { type: 'json', required: true },
		},
		behaviors: ['timestamps'],
	});

const d4 = (pattern: string | undefined) =>
	deriveProjectFromSet({ entities: [fieldValue(pattern), fieldDefinition], junctions: [] }).warnings;

const D4_WARNING =
	'field_value.eav_value_table: `FieldValueService.findMergedByEntity` calls `FieldValueRepository.findByEntityIdAndType`, which field_value does not emit';

describe('D4 — every delegate resolves on its target, emitted or inherited', () => {
	it('W0 (control): pattern Metadata — the inherited findByEntityIdAndType resolves it', () => {
		expect(d4('Metadata')).toEqual([]);
	});

	it('W1: no pattern (Base) — exactly the one warning', () => {
		expect(d4(undefined)).toEqual([D4_WARNING]);
	});

	it('W2: pattern Integrated — exactly the one warning', () => {
		expect(d4('Integrated')).toEqual([D4_WARNING]);
	});
});

// ── a repository-layer delegate names the repository class ─────────────────
describe('checkDelegate names the layer it checks', () => {
	it('a child repository method whose base repository lacks the delegate is reported against the child repository class', () => {
		const project = deriveProjectFromSet(baselineSet());
		const email = project.entities.email;
		const communication = project.entities.communication;
		const method = email.repository.methods.find((m) => m.delegatesTo?.layer === 'repository');
		expect(method).toBeDefined();
		const to = method!.delegatesTo!;
		const stripped = {
			...communication,
			repository: { ...communication.repository, methods: communication.repository.methods.filter((m) => m.name !== to.method) },
		};
		const warning = checkDelegate(email, 'repository', method!, to, stripped);
		expect(warning).toContain(`\`${email.repository.className}.${method!.name}\` calls`);
		expect(warning).not.toContain(email.service.className);
	});
});

// ── LAYER-2: a read's other paths resolve as its delegate does ─────────────
describe('alsoCalls — every path a read takes resolves on its target', () => {
	it("a child whose repository lacks `countFlat`: its `page` is reported, though its delegate (`list`) resolves", () => {
		const { entities } = deriveProjectFromSet(baselineSet());
		expect(delegateWarnings(entities, new Set())).toEqual([]);

		const { email } = entities;
		const methods = email.repository.methods.filter((m) => m.name !== 'countFlat');
		expect(methods).toHaveLength(email.repository.methods.length - 1);
		const without = { ...entities, email: { ...email, repository: { ...email.repository, methods } } };
		const warnings = delegateWarnings(without, new Set());
		expect(warnings).toContain('email.page: `EmailService.page` calls `EmailRepository.countFlat`, which email does not emit');
	});
});

// ── LAYER-1: a relationship derives no service method ─────────────────
describe('a relationship derives no service method (LAYER-1)', () => {
	it('neither side of a belongs_to / has_many pair gets a method on its service, and nothing warns', () => {
		const account = def({
			entity: { name: 'account', plural: 'accounts' },
			fields: { name: { type: 'string', required: true } },
			relationships: { contacts: { type: 'has_many', target: 'contact', foreign_key: 'account_id' } },
		});
		const contact = def({
			entity: { name: 'contact', plural: 'contacts' },
			fields: { email: { type: 'string', required: true } },
			relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id' } },
		});
		const project = deriveProjectFromSet({ entities: [account, contact], junctions: [] });
		expect(project.warnings).toEqual([]);
		const names = (entity: string) => project.entities[entity]!.service.methods.map((m) => m.name);
		expect(names('account')).not.toContain('contacts');
		expect(names('contact')).not.toContain('account');
		// The key holder keeps its repository FK finder; no service method delegates to another entity.
		expect(project.entities.contact!.repository.methods.some((m) => m.kind === 'fk_finder' && m.name === 'findByAccountId')).toBe(true);
		for (const surface of Object.values(project.entities)) {
			for (const m of surface.service.methods) expect(m.delegatesTo?.entity ?? surface.entity).toBe(surface.entity);
		}
	});
});
