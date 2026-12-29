/**
 * SYNC-DIFF-1 — the names a synced record keeps for itself (`validateSyncedNames`). Every case is a parent and a synced
 * contact that loads clean, with one line added.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'bun:test';
import { stringify } from 'yaml';

import { entitySetRejections } from '../../cli/shared/entity-render';
import type { Context } from '../../cli/shared/context';
import { analyzeDomain } from '../../index';

import { validateSyncedNames } from '../../parser/validate-synced-names';
import { definitionsOf, parseRaw, schemaIssues, type RawYaml } from './inheritance-family';

const text = { type: 'string' };

function account(synced = true): RawYaml {
	return {
		entity: { name: 'account', plural: 'accounts', ...(synced ? { pattern: 'Integrated' } : {}) },
		fields: { name: text },
	};
}

function contact(over: (raw: RawYaml) => void = () => {}): RawYaml {
	const raw: RawYaml = {
		entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
		behaviors: ['timestamps'],
		fields: { name: text },
		relationships: { account: { type: 'belongs_to', target: 'account', foreign_key: 'account_id', nullable: true } },
	};
	over(raw);
	return raw;
}

const field = (name: string) => (raw: RawYaml) => {
	(raw.fields as Record<string, unknown>)[name] = text;
};

function messages(...raws: RawYaml[]): string[] {
	return validateSyncedNames(raws.map((raw) => parseRaw(raw)), { definitions: definitionsOf(raws), tenancyColumn: 'tenant_id' }).map((i) => i.message);
}

const refused = (name: string, says: string) => `'contact.fields.${name}': '${name}' is ${says}. Give this field another name.`;

describe('validateSyncedNames', () => {
	it('passes a synced entity with fields of its own', () => {
		expect(messages(account(), contact())).toEqual([]);
	});

	it.each([
		['fields', 'the custom-field values in a synced record'],
		['account_external_id', "how a synced record names its 'account'"],
	])('refuses a field `%s`', (name, says) => {
		expect(messages(account(), contact(field(name)))).toEqual([refused(name, says)]);
	});

	it('allows a declared `id`: codegen reads it and writes it once', () => {
		expect(messages(account(), contact(field('id')))).toEqual([]);
	});

	it("names no parent by the tenant's column, so its `_external_id` is free", () => {
		const raw = contact((c) => {
			c.tenant_scoped = true;
			(c.fields as Record<string, unknown>).tenant_id = { type: 'uuid', required: true };
			field('workspace_external_id')(c);
			c.relationships = { workspace: { type: 'belongs_to', target: 'account', foreign_key: 'tenant_id' } };
		});
		expect(messages(account(), raw)).toEqual([]);
	});

	it('leaves a parent whose base is not there to the rule that says so', () => {
		const orphan = account(false);
		orphan.inherits = 'nobody';
		expect(messages(orphan, contact(field('account_external_id')))).toEqual([]);
	});

	it('refuses it also when the sync leaves the column alone (`exclude_fields`)', () => {
		const excluded = contact((raw) => {
			field('account_external_id')(raw);
			raw.integration = { sink: { exclude_fields: ['account_external_id'] } };
		});
		expect(messages(account(), excluded)).toHaveLength(1);
	});

	it('refuses the name of a synced self-parent', () => {
		const raw = contact((c) => {
			c.relationships = { manager: { type: 'belongs_to', target: 'contact', foreign_key: 'manager_id', nullable: true } };
			field('manager_external_id')(c);
		});
		expect(messages(raw)).toEqual([refused('manager_external_id', "how a synced record names its 'manager'")]);
	});

	it('allows `<relation>_external_id` without a synced parent of that name', () => {
		expect(messages(account(), contact(field('conversation_external_id')))).toEqual([]);
		expect(messages(account(false), contact(field('account_external_id')))).toEqual([]);
	});

	it.each(['external_id', 'created_at', 'updated_at'])('leaves `%s` to the schema, which refuses it already', (name) => {
		expect(schemaIssues(contact(field(name)))).toEqual([expect.stringContaining(`'${name}' would be on the table twice`)]);
	});

	it('leaves an entity that is not synced alone', () => {
		const raw = contact((c) => {
			c.entity = { name: 'contact', plural: 'contacts' };
			for (const name of ['fields', 'account_external_id']) field(name)(c);
		});
		expect(messages(account(), raw)).toEqual([]);
	});
});

/** Both ways the CLI reads a whole set run the rule: `entity validate` / `analyze`, and every command that generates. */
describe('a synced name over a project on disk', () => {
	async function inProject<T>(run: (root: string, entities: string) => Promise<T>): Promise<T> {
		const root = mkdtempSync(path.join(tmpdir(), 'synced-names-'));
		const entities = path.join(root, 'entities');
		mkdirSync(entities);
		for (const raw of [account(), contact(field('fields'))]) {
			writeFileSync(path.join(entities, `${raw.entity.name}.yaml`), stringify(raw));
		}
		try {
			return await run(root, entities);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
	const message = refused('fields', 'the custom-field values in a synced record');

	it('is an issue of the analysis', async () => {
		const issues = await inProject(async (_root, entities) => (await analyzeDomain(entities, { nonEntityDirs: [] })).issues);
		expect(issues.filter((i) => i.severity === 'error').map((i) => i.message)).toEqual([message]);
	});

	it('stops generation', async () => {
		const rejections = await inProject(async (root) => (await entitySetRejections({ cwd: root, config: null } as Context)).model);
		expect(rejections.map((r) => r.message)).toEqual([message]);
	});
});
