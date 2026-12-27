/**
 * `assertEveryMethodAsks` and `untouched` (ACCESS-2c-2): what an app checks its own service methods with. Each way a method
 * can fail to ask is named, and the types owe a row for every public method.
 */
import { describe, expect, it } from 'bun:test';

import { Access } from '../../../../runtime/access';
import { assertEveryMethodAsks, untouched, type Calls } from '../../../../runtime/access/testing';

interface Rows {
	find(id: string): Promise<string>;
}

class Tasks {
	readonly label = 'tasks';
	readonly analytics: any = undefined;
	protected readonly access = new Access<'task.read' | 'task.reassign'>();
	constructor(protected readonly rows: Rows) {}

	async asks(id: string): Promise<string> {
		this.access.require('task.read');
		return this.rows.find(id);
	}
	/** Not async: it refuses by throwing. */
	asksAtOnce(): string {
		this.access.require('task.read');
		return 'yes';
	}
	protected row(): string {
		return 'asks nothing, on purpose';
	}
}

class Forgetful extends Tasks {
	async readsFirst(id: string): Promise<string> {
		const row = await this.rows.find(id);
		this.access.require('task.reassign');
		return row;
	}
	async answers(): Promise<string> {
		return 'to anybody';
	}
}

const ASKING = { asks: ['1'], asksAtOnce: [] } as const;

describe('assertEveryMethodAsks', () => {
	it('passes when each one refuses somebody who holds nothing', async () => {
		await assertEveryMethodAsks(new Tasks(untouched('rows')), ASKING);
	});

	it('names every one that did anything else, and how', async () => {
		const failed = assertEveryMethodAsks(new Forgetful(untouched('rows')), { ...ASKING, readsFirst: ['1'], answers: [] });
		await expect(failed).rejects.toThrow(
			'Forgetful: somebody who holds no permission was not refused.\n' +
				'  readsFirst: failed before it asked: rows.find was touched\n' +
				'  answers: answered\n',
		);
	});

	it('one that has to read first passes over a stub', async () => {
		await assertEveryMethodAsks(new Forgetful({ find: async () => 'row' }), { ...ASKING, readsFirst: ['1'], answers: [] }).then(
			() => expect.unreachable(),
			(err: Error) => {
				expect(err.message).toContain('answers: answered');
				expect(err.message).not.toContain('readsFirst');
			},
		);
	});

	it('a row for no method, and no rows at all, are said', async () => {
		await expect(assertEveryMethodAsks({} as Tasks, ASKING)).rejects.toThrow('asks: is no method of it');
		await expect(assertEveryMethodAsks({}, {})).rejects.toThrow('no method was given');
	});

	it('the types owe a row for each public method, and none for a field, a protected method or `any`', () => {
		const all: Calls<Forgetful> = { ...ASKING, readsFirst: [], answers: [] };
		// @ts-expect-error `answers` has no row.
		const missing: Calls<Forgetful> = { ...ASKING, readsFirst: [] };
		// @ts-expect-error A protected method can't have one.
		const more: Calls<Tasks> = { ...ASKING, row: [] };
		expect([all, missing, more]).toHaveLength(3);
	});
});
