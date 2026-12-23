/**
 * #830 — an event's payload is read from the row: the use case that publishes an update has a partial body, and the one
 * that publishes a delete has none, so a payload key read from the body did not compile there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '../../..');
let dir: string;

const events = (name: string) =>
	`emits: [${name}_created, ${name}_updated, ${name}_deleted]\nevents:\n` +
	['created', 'updated', 'deleted']
		.map((op) => `  - name: ${name}_${op}\n    queue: domain-events\n    body: { ${name}_id: uuid, created_by: uuid, reason: string }\n`)
		.join('');

const ENTITIES: Record<string, string> = {
	person: 'entity: { name: person, plural: people }\nfields: { name: { type: string } }\n',
	// A plain field.
	ticket: `entity: { name: ticket, plural: tickets }\nfields: { created_by: { type: uuid, required: true } }\n${events('ticket')}`,
	// The same column as a belongs_to's key.
	task:
		'entity: { name: task, plural: tasks }\nfields: { title: { type: string } }\nrelationships:\n' +
		`  creator: { type: belongs_to, target: person, foreign_key: created_by }\n${events('task')}`,
	// Columns no field declares: the tenant's, the timestamps'.
	order:
		'entity: { name: order, plural: orders }\ntenant_scoped: true\nbehaviors: [timestamps]\n' +
		'fields: { title: { type: string } }\nemits: [order_created, order_updated, order_deleted]\n',
};
const ORDER_EVENTS = ['created', 'updated', 'deleted'].map((op) => `order_${op}`);

beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emits-payload-'));
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'runtime: package\n');
	fs.mkdirSync(path.join(dir, 'entities'));
	for (const [name, text] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(dir, `entities/${name}.yaml`), text);
	fs.mkdirSync(path.join(dir, 'events'));
	for (const type of ORDER_EVENTS) {
		const payload = 'payload:\n  created_at: { type: date }\n  tenant_id: { type: uuid, nullable: true }\n';
		fs.writeFileSync(path.join(dir, `events/${type}.yaml`), `type: ${type}\ndirection: change\naggregate: order\n${payload}`);
	}
	const r = spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force', '--cwd', dir], {
		encoding: 'utf-8',
	});
	expect(r.status, r.stdout + r.stderr).toBe(0);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('emits: payload keys read the row (#830)', () => {
	for (const [name, plural] of [
		['ticket', 'tickets'],
		['task', 'tasks'],
	]) {
		for (const op of ['create', 'update', 'delete']) {
			it(`${name}, ${op}`, () => {
				const text = fs.readFileSync(path.join(dir, `src/modules/${plural}/use-cases/${op}-${name}.use-case.ts`), 'utf8');
				const payload = text.slice(text.indexOf('typedEvents.publish('));
				expect(payload).toContain('createdBy: entity.createdBy,');
				expect(payload).toContain(`${name}Id: entity.id,`);
				expect(payload).toContain('reason: null as unknown as string, // TODO: supply reason');
				expect(payload).not.toContain('dto.');
			});
		}
	}

	it('a column no field declares is read from the row too', () => {
		for (const op of ['create', 'update', 'delete']) {
			const text = fs.readFileSync(path.join(dir, `src/modules/orders/use-cases/${op}-order.use-case.ts`), 'utf8');
			const payload = text.slice(text.indexOf('typedEvents.publish('));
			expect(payload).toContain('createdAt: entity.createdAt,');
			expect(payload).toContain('tenantId: entity.tenantId,');
			expect(payload).not.toContain('TODO: supply');
		}
	});
});
