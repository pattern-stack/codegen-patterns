/**
 * #830 — an event's payload is read from the row the service wrote (LAYER-3), on a create, an update and a delete alike: an
 * update's body is partial and a delete has none. The project's own CLI run, over every way a column comes to be.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grantEverything } from '../../../test/_grant-everything';

const REPO = path.resolve(import.meta.dir, '../../..');
let dir: string;

const events = (name: string) =>
	`emits: [${name}_created, ${name}_updated, ${name}_deleted]\nevents:\n` +
	['created', 'updated', 'deleted']
		.map((op) => `  - name: ${name}_${op}\n    queue: domain-events\n    body: { ${name}_id: uuid, created_by: uuid }\n`)
		.join('');

const ENTITIES: Record<string, string> = {
	person: 'entity: { name: person, plural: people, patterns: [Actor], config: { Actor: { kind: individual } } }\nfields: { name: { type: string, required: true } }\n',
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
	// A kind of a base: its row is flat, so its event reads what the base's behaviors, keys, roles and fields put there too.
	card:
		'entity: { name: card, plural: cards, patterns: [Communication] }\nroles: { sender: { target: person, cardinality: one } }\ndiscriminator: kind\nbehaviors: [timestamps, user_tracking]\n' +
		'fields: { kind: { type: enum, choices: [photo, plain], required: true }, title: { type: string, required: true } }\n' +
		'relationships:\n  printer: { type: belongs_to, target: person, foreign_key: printed_by, nullable: false }\n',
	photo_card:
		'entity: { name: photo_card, plural: photo_cards }\ninherits: { base: card, as: photo }\nfields: { url: { type: string, required: true } }\n' +
		'emits: [photo_card_created, photo_card_updated, photo_card_deleted]\nevents:\n' +
		['created', 'updated', 'deleted']
			.map(
				(write) =>
					`  - name: photo_card_${write}\n    queue: domain-events\n    body: { photo_card_id: uuid, user_id: uuid, printed_by: uuid, sender_person_id: uuid, title: string, url: string }\n`,
			)
			.join(''),
};
const ORDER_EVENTS = ['created', 'updated', 'deleted'].map((op) => `order_${op}`);

const generate = (cwd: string) =>
	spawnSync('bun', [path.join(REPO, 'src/cli/index.ts'), 'entity', 'new', '--all', '--force', '--cwd', cwd], { encoding: 'utf-8' });

beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emits-payload-'));
	fs.writeFileSync(path.join(dir, 'codegen.config.yaml'), 'runtime: package\n');
	fs.mkdirSync(path.join(dir, 'entities'));
	for (const [name, text] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(dir, `entities/${name}.yaml`), text);
	fs.mkdirSync(path.join(dir, 'events'));
	for (const type of ORDER_EVENTS) {
		const payload = 'payload:\n  created_at: { type: datetime }\n  tenant_id: { type: uuid, nullable: true }\n';
		fs.writeFileSync(path.join(dir, `events/${type}.yaml`), `type: ${type}\ndirection: change\naggregate: order\n${payload}`);
	}
	grantEverything(dir);
	const r = generate(dir);
	expect(r.status, r.stdout + r.stderr).toBe(0);
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The payload the service publishes for a write, as printed. */
function payloadOf(plural: string, name: string, write: string, entity: string = name): string {
	const text = fs.readFileSync(path.join(dir, `src/modules/${plural}/${name}.service.ts`), 'utf8');
	return new RegExp(`'${entity}_${write}',\\n\\s+entity\\.id,\\n\\s+\\{([\\s\\S]*?)\\n\\s+\\},`).exec(text)?.[1] ?? '';
}

describe('emits: payload keys read the row (#830)', () => {
	for (const write of ['created', 'updated', 'deleted']) {
		for (const [name, plural] of [
			['ticket', 'tickets'],
			['task', 'tasks'],
		] as const) {
			it(`${name}, ${write}`, () => {
				const payload = payloadOf(plural, name, write);
				expect(payload).toContain('createdBy: entity.createdBy,');
				expect(payload).toContain(`${name}Id: entity.id,`);
			});
		}

		it(`a column no field declares is read from the row too, ${write}`, () => {
			const payload = payloadOf('orders', 'order', write);
			expect(payload).toContain('createdAt: entity.createdAt,');
			expect(payload).toContain('tenantId: entity.tenantId,');
		});
	}

	it('a family child reads its base’s columns: the user it belongs to, a key, a role’s key and a field', () => {
		for (const write of ['created', 'updated', 'deleted']) {
			const payload = payloadOf('photo-cards', 'photo-card', write, 'photo_card');
			for (const line of ['photoCardId: entity.id,', 'userId: entity.userId,', 'printedBy: entity.printedBy,', 'senderPersonId: entity.senderPersonId,', 'title: entity.title,', 'url: entity.url,']) {
				expect(payload).toContain(line);
			}
		}
	});

	it('a key nothing can supply stops the run, naming the event and the key', () => {
		const one = fs.mkdtempSync(path.join(os.tmpdir(), 'emits-refused-'));
		try {
			fs.writeFileSync(path.join(one, 'codegen.config.yaml'), 'runtime: package\n');
			fs.mkdirSync(path.join(one, 'entities'));
			fs.writeFileSync(
				path.join(one, 'entities/ticket.yaml'),
				'entity: { name: ticket, plural: tickets }\nfields: { title: { type: string } }\nemits: [ticket_deleted]\n' +
					'events:\n  - { name: ticket_deleted, queue: domain-events, body: { reason: string } }\n',
			);
			const r = generate(one);
			expect(r.status).not.toBe(0);
			expect(r.stdout + r.stderr).toContain("'ticket' emits 'ticket_deleted', whose field 'reason' the row can't supply");
		} finally {
			fs.rmSync(one, { recursive: true, force: true });
		}
	});
});
