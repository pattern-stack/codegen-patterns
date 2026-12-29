/**
 * ACCESS-2c-2: a record saved with its custom fields asks for every permission before the first write. The two are two
 * services' writes in one transaction, and a bus that isn't part of it (Redis, memory) has the record's event out by the
 * time the second is asked. The generated use cases and both generated services, run over parts that only write down what
 * reaches them.
 */
import { beforeAll, describe, expect, it } from 'bun:test';

import { asActor } from '../../../../runtime/access/testing';
import { ForbiddenError } from '../../../../runtime/errors';
import { anyClass, evaluate } from '../_evaluate';
import { renderAllBackendFiles } from '../_render';
import { RENDER_MATRIX } from '../_render-matrix';

type Built = new (...parts: unknown[]) => Record<string, (...args: unknown[]) => Promise<unknown>>;
const ID = '00000000-0000-4000-8000-000000000001';

describe('a record sent with custom fields', () => {
	let classes: Record<string, Built>;

	beforeAll(async () => {
		const set = RENDER_MATRIX.find((c) => c.id === 'matrix-eav-value-table')!;
		const files = renderAllBackendFiles(set, set.entities.map((d) => d.entity.name));
		const load = (path: string) => evaluate(files, `src/modules/${path}.ts`, { '.repository.ts': anyClass() });
		const loaded = await Promise.all(
			['leads/use-cases/create-lead.use-case', 'leads/use-cases/update-lead.use-case', 'leads/lead.service', 'field-values/field-value.service'].map(load),
		);
		classes = Object.assign({}, ...loaded) as Record<string, Built>;
	});

	/** What was written and published, in order, and how it ended, for somebody who holds `holds`. */
	async function send(useCase: 'CreateLeadUseCase' | 'UpdateLeadUseCase', args: unknown[], holds: string[]) {
		const did: string[] = [];
		const row = { id: ID, userId: ID, name: 'a' };
		const write = async () => (did.push('row'), row);
		const leads = { create: write, update: write, findForWrite: async () => row, tenantOf: () => undefined, isDeleted: () => false, isEncrypted: () => false };
		const eventBus = { publishMany: async (events: { type: string }[]) => void did.push(...events.map((e) => e.type)) };
		const service = Object.assign(new classes['LeadService']!(leads), { eventBus });
		const values = { upsertCurrentValues: async (rows: { value: unknown }[]) => void did.push(...rows.map((r) => `field ${JSON.stringify(r.value)}`)) };
		const fields = new classes['FieldValueService']!(values, { list: async () => [{ id: ID, key: 'tier', entityType: 'lead' }] });
		const db = { transaction: (fn: (tx: object) => Promise<unknown>) => fn({}) };
		const ended = await asActor({ holds }, () =>
			new classes[useCase]!(service, fields, db)['execute']!(...args).then(
				() => 'saved',
				(err: Error) => (err instanceof ForbiddenError ? `refused ${err.details?.['permission']}` : String(err)),
			),
		);
		return { did, ended };
	}

	const FIELDS = { fields: { tier: 'gold' } };
	const WRITES = [
		{ what: 'a create', useCase: 'CreateLeadUseCase', args: [{ name: 'a', userId: ID, ...FIELDS }], own: 'lead.create', event: 'lead.created' },
		{ what: 'an update', useCase: 'UpdateLeadUseCase', args: [ID, { name: 'b', ...FIELDS }], own: 'lead.update', event: 'lead.updated' },
		{ what: 'an update of the fields alone', useCase: 'UpdateLeadUseCase', args: [ID, FIELDS], own: 'lead.update', event: 'lead.updated' },
	] as const;
	const VALUES = ['field_value.create', 'field_value.update'];

	for (const { what, useCase, args, own, event } of WRITES) {
		it(`${what}: without one of the permissions nothing is written and nothing is published`, async () => {
			for (const missing of [own, ...VALUES]) {
				const holds = [own, ...VALUES].filter((p) => p !== missing);
				expect(await send(useCase, [...args], holds)).toEqual({ did: [], ended: `refused ${missing}` });
			}
			const all = await send(useCase, [...args], [own, ...VALUES]);
			expect(all).toEqual({ did: ['row', event, 'field "gold"'], ended: 'saved' });
		});
	}

	it('with no custom fields, the record’s own permission is enough', async () => {
		expect(await send('CreateLeadUseCase', [{ name: 'a', userId: ID, fields: {} }], ['lead.create'])).toEqual({ did: ['row', 'lead.created'], ended: 'saved' });
		expect((await send('UpdateLeadUseCase', [ID, { name: 'b' }], ['lead.update'])).ended).toBe('saved');
	});
});
