/**
 * The form's `many_to_many` writes an entity (PART-3): the file it previews must GENERATE, not only parse.
 *
 * A link's unique index holds up to four columns, so its derived name passes Postgres's 63 bytes on ordinary entity
 * names; the schema and `entity validate` accept such a file and `entity new` refuses it. So one project holds
 * the awkward cases (a tenant-scoped pair with types, a self-link on a long name, a pair with nothing of its own) and
 * the real CLI generates it.
 *
 * A link is tenant-scoped when either end is: its rows say which of a tenant's rows belong together. The ends are read
 * through `src/schema/tenancy.ts`, so a family child counts by its base (R5: a child may not declare `tenant_scoped`).
 * The tenant column is never in the natural key's `fields:`: the generator puts it first by itself and refuses it there.
 *
 * A link is one user's when either end is (USER-1), by the end's own `user_tracking` or by its base's or owner's, and it
 * says `sync: api` where the project would otherwise make it a live feed beside an end that is none (SYNC-2). An end hidden
 * from a way in (`expose:`, TRPC-1) hides the link there too, since a link's reads carry its ends' references.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

import { grantEverything } from '../../../test/_grant-everything';
import type { RelationshipRequest } from '../../studio/shared/api';
import { previewRelationship, writeRelationship } from '../../studio/server/relationships';

const CLI = path.resolve(import.meta.dir, '../../cli/index.ts');
const roots: string[] = [];
afterAll(() => {
	for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const plain = (name: string, plural: string) =>
	`entity:\n  name: ${name}\n  plural: ${plural}\nfields:\n  label:\n    type: string\n    required: true\n`;
const scoped = (name: string, plural: string, column?: string) =>
	`${plain(name, plural)}  ${column ?? 'tenant_id'}:\n    type: uuid\n    required: true\n` +
	(column ? `tenant_scoped: { column: ${column} }\n` : 'tenant_scoped: true\n');
/** The same, whose tenant column says which entity is the tenant (TEN-2). */
const pointing = (yaml: string, column: string, table: string) => yaml.replace(`  ${column}:\n    type: uuid\n`, `$&    foreign_key: ${table}.id\n`);

const ENTITIES: Record<string, string> = {
	contact: scoped('contact', 'contacts'),
	opportunity: scoped('opportunity', 'opportunities'),
	// Its own tenant column, not the project's.
	depot: scoped('depot', 'depots', 'operator_id'),
	topic: plain('topic', 'topics'),
	organization: plain('organization', 'organizations'),
	// A family: the base is tenant-scoped, and the child may not say so itself (R5).
	communication:
		'entity:\n  name: communication\n  plural: communications\ndiscriminator: kind\ntenant_scoped: true\nfields:\n' +
		'  kind:\n    type: enum\n    choices: [meeting, email]\n    required: true\n  tenant_id:\n    type: uuid\n    required: true\n',
	meeting: 'entity:\n  name: meeting\n  plural: meetings\ninherits: communication\nfields:\n  title:\n    type: string\n',
};

function mkProject(config = 'paths:\n  entities: entities\n'): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-link-form-'));
	roots.push(root);
	fs.mkdirSync(path.join(root, 'entities'), { recursive: true });
	fs.writeFileSync(path.join(root, 'codegen.config.yaml'), config);
	for (const [name, body] of Object.entries(ENTITIES)) fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), body);
	return root;
}

const link = (from: string, to: string, options: RelationshipRequest['options'] = {}): RelationshipRequest => ({
	from,
	to,
	kind: 'many_to_many',
	options,
});
const preview = (root: string, req: RelationshipRequest) => {
	const files = previewRelationship(root, req);
	expect(files).toHaveLength(1);
	return { path: files[0]!.path, yaml: parse(files[0]!.content) as Record<string, any> };
};

describe('the file it writes', () => {
	const root = mkProject();

	it('a pair with nothing of its own: two belongs_to, `fields: {}`, the pair as a named natural key', () => {
		expect(preview(root, link('organization', 'topic'))).toEqual({
			path: 'entities/organization_topic.yaml',
			yaml: {
				entity: { name: 'organization_topic', plural: 'organization_topics' },
				behaviors: ['timestamps'],
				fields: {},
				relationships: {
					organization: { type: 'belongs_to', target: 'organization', foreign_key: 'organization_id' },
					topic: { type: 'belongs_to', target: 'topic', foreign_key: 'topic_id' },
				},
				unique_indexes: [
					{ fields: ['organization_id', 'topic_id'], natural_key: true, name: 'organization_topics_pair_uniq' },
				],
			},
		});
	});

	it('`types` is an enum in the key; `through` is the name', () => {
		const { path: file, yaml } = preview(root, link('organization', 'topic', { through: 'interest', types: ['follows', 'owns'] }));
		expect(file).toBe('entities/interest.yaml');
		expect(yaml.entity).toEqual({ name: 'interest', plural: 'interests' });
		expect(yaml.fields).toEqual({ type: { type: 'enum', choices: ['follows', 'owns'], required: true } });
		expect(yaml.unique_indexes).toEqual([
			{ fields: ['organization_id', 'topic_id', 'type'], natural_key: true, name: 'interests_pair_uniq' },
		]);
	});

	it('a self-link names its two keys by direction', () => {
		const { path: file, yaml } = preview(root, link('organization', 'organization'));
		expect(file).toBe('entities/organization_link.yaml');
		expect(yaml.relationships).toEqual({
			from_organization: { type: 'belongs_to', target: 'organization', foreign_key: 'from_organization_id' },
			to_organization: { type: 'belongs_to', target: 'organization', foreign_key: 'to_organization_id' },
		});
	});

	it('the index name carries the project’s table prefix, as every index name does', () => {
		const prefixed = mkProject('paths:\n  entities: entities\ntables:\n  prefix: app_\n');
		expect(preview(prefixed, link('organization', 'topic')).yaml.unique_indexes[0].name).toBe('app_organization_topics_pair_uniq');
	});
});

describe('tenancy: the link is scoped when either end is', () => {
	const root = mkProject();
	const tenancy = (from: string, to: string) => {
		const { yaml } = preview(root, link(from, to));
		return { scoped: yaml.tenant_scoped, field: yaml.fields.tenant_id ?? yaml.fields.operator_id, key: yaml.unique_indexes[0].fields };
	};
	const uuid = { type: 'uuid', required: true };

	it('both ends', () => {
		expect(tenancy('contact', 'opportunity')).toEqual({
			scoped: true,
			field: uuid,
			key: ['contact_id', 'opportunity_id'],
		});
	});
	it('only `from`', () => {
		expect(tenancy('contact', 'topic').scoped).toBe(true);
	});
	it('only `to`', () => {
		expect(tenancy('topic', 'contact')).toEqual({ scoped: true, field: uuid, key: ['topic_id', 'contact_id'] });
	});
	it('a family child, through its base', () => {
		expect(tenancy('meeting', 'topic')).toEqual({ scoped: true, field: uuid, key: ['meeting_id', 'topic_id'] });
	});
	it('an end with its own column keeps that column', () => {
		expect(tenancy('topic', 'depot')).toEqual({
			scoped: { column: 'operator_id' },
			field: uuid,
			key: ['topic_id', 'depot_id'],
		});
	});
	it('neither end: not scoped', () => {
		expect(tenancy('organization', 'topic')).toEqual({ scoped: undefined, field: undefined, key: ['organization_id', 'topic_id'] });
	});
	it('the tenant itself as an end: its key IS the tenant column, written once', () => {
		const own = mkProject('paths:\n  entities: entities\ntenancy:\n  column: organization_id\n');
		fs.writeFileSync(path.join(own, 'entities', 'contact.yaml'), pointing(scoped('contact', 'contacts').replace('tenant_id', 'organization_id'), 'organization_id', 'organizations'));
		const { yaml } = preview(own, link('contact', 'organization'));
		expect(yaml.tenant_scoped).toBe(true);
		expect(yaml.fields).toEqual({});
		expect(yaml.unique_indexes[0].fields).toEqual(['contact_id']);
	});
});

/** Entities whose rows are one user's: by themselves, through a base, through an owner. */
const PERSONAL: Record<string, string> = {
	memo: `${plain('memo', 'memos')}behaviors: [user_tracking]\n`,
	card:
		'entity:\n  name: card\n  plural: cards\ndiscriminator: kind\nbehaviors: [timestamps, user_tracking]\nfields:\n' +
		'  kind:\n    type: enum\n    choices: [photo_card, text_card]\n    required: true\n',
	photo_card: 'entity:\n  name: photo_card\n  plural: photo_cards\ninherits: card\nfields:\n  url:\n    type: string\n',
	memo_page:
		`${plain('memo_page', 'memo_pages')}relationships:\n  memo:\n    type: part_of\n    target: memo\n` +
		'    foreign_key: memo_id\n    inverse: pages\n',
};
function personalProject(config?: string): string {
	const root = mkProject(config);
	for (const [name, body] of Object.entries(PERSONAL)) fs.writeFileSync(path.join(root, 'entities', `${name}.yaml`), body);
	return root;
}

describe('the link is one user’s when either end is', () => {
	const root = personalProject();
	const behaviors = (from: string, to: string) => preview(root, link(from, to)).yaml.behaviors;
	const OWNED = ['timestamps', 'user_tracking'];

	it('either way round', () => {
		expect(behaviors('memo', 'topic')).toEqual(OWNED);
		expect(behaviors('topic', 'memo')).toEqual(OWNED);
	});
	it('a family child, through its base; a part, through its owner', () => {
		expect(behaviors('photo_card', 'topic')).toEqual(OWNED);
		expect(behaviors('topic', 'memo_page')).toEqual(OWNED);
	});
	it('neither end: nobody’s', () => {
		expect(behaviors('contact', 'topic')).toEqual(['timestamps']);
	});
});

describe('a link between a user’s own row and a user', () => {
	const shareProject = () => {
		const root = personalProject();
		fs.writeFileSync(path.join(root, 'entities', 'user.yaml'), plain('user', 'users'));
		return root;
	};

	it('gives the user it is shared with a key of its own, and says why', () => {
		const root = shareProject();
		for (const [from, to, keys] of [['memo', 'user', ['memo_id', 'with_user_id']], ['user', 'memo', ['with_user_id', 'memo_id']]] as const) {
			const { yaml } = preview(root, link(from, to));
			expect(yaml.behaviors).toEqual(['timestamps', 'user_tracking']);
			expect(yaml.relationships.with_user).toEqual({ type: 'belongs_to', target: 'user', foreign_key: 'with_user_id' });
			expect(yaml.unique_indexes[0].fields).toEqual([...keys]);
		}
		expect(previewRelationship(root, link('memo', 'user'))[0]!.content).toMatch(/^# `with_user`, not `user`: .*`user_id`.*$/m);
	});
	it('so the request says whom, and the server says who made it', () => {
		const root = shareProject();
		writeRelationship(root, link('memo', 'user'));
		grantEverything(root);
		const r = spawnSync('bun', [CLI, 'entity', 'new', '--all', '--force'], { cwd: root, encoding: 'utf8' });
		expect(`exit ${r.status}\n${r.stderr}`).toStartWith('exit 0\n');
		const dto = fs.readFileSync(path.join(root, 'src/modules/memo-users/dto/create-memo-user.dto.ts'), 'utf8');
		expect(dto).toContain('withUserId: z.guid()');
		expect(dto).not.toContain(' userId:');
	});
	it('a shared row and a user need none: the link is not one user’s', () => {
		const { yaml } = preview(shareProject(), link('topic', 'user'));
		expect(yaml.behaviors).toEqual(['timestamps']);
		expect(yaml.relationships.user.foreign_key).toBe('user_id');
	});
});

const ELECTRIC = 'paths:\n  entities: entities\ngenerate:\n  frontend: true\nfrontend:\n  sync:\n    mode: electric\n';

describe('a link is a live feed exactly when both its ends are', () => {
	const sync = (config: string, from: string, to: string) => {
		const root = mkProject(config);
		// `topic` is read over HTTP only, `organization` has no way in at all, `contact` and `opportunity` follow the project.
		fs.writeFileSync(path.join(root, 'entities', 'topic.yaml'), plain('topic', 'topics').replace('plural: topics', 'plural: topics\n  sync: api'));
		fs.writeFileSync(path.join(root, 'entities', 'organization.yaml'), `${plain('organization', 'organizations')}api: false\n`);
		return preview(root, link(from, to)).yaml.entity.sync;
	};

	it('an end that is none keeps it out', () => {
		expect(sync(ELECTRIC, 'contact', 'topic')).toBe('api');
		expect(sync(ELECTRIC, 'organization', 'contact')).toBe('api');
	});
	it('nothing to say when both are, or when nothing syncs by itself', () => {
		expect(sync(ELECTRIC, 'contact', 'opportunity')).toBeUndefined();
		expect(sync('paths:\n  entities: entities\n', 'contact', 'topic')).toBeUndefined();
	});
});

const TRPC =
	'paths:\n  entities: entities\ntarget: { database: postgres, orm: drizzle, wiring: pattern-stack, http: hono }\ngenerate:\n  trpc: true\n';
/** Entities that are not on every way in the project generates. */
function hiddenEnds(config = TRPC): string {
	const root = mkProject(config);
	const expose = (name: string, plural: string, ways: string) => plain(name, plural).replace(`plural: ${plural}`, `plural: ${plural}\n  expose: [${ways}]`);
	fs.writeFileSync(path.join(root, 'entities', 'topic.yaml'), expose('topic', 'topics', 'rest'));
	fs.writeFileSync(path.join(root, 'entities', 'badge.yaml'), expose('badge', 'badges', 'trpc'));
	fs.writeFileSync(path.join(root, 'entities', 'vault.yaml'), `${plain('vault', 'vaults')}api: false\n`);
	return root;
}

describe('a link is hidden from a way in when an end is', () => {
	const ways = (from: string, to: string, config?: string) => {
		const { yaml } = preview(hiddenEnds(config), link(from, to));
		return { expose: yaml.entity.expose, api: yaml.api };
	};

	it('by the ways both ends have; with none in common, it has none', () => {
		expect(ways('topic', 'organization')).toEqual({ expose: ['rest'], api: undefined });
		expect(ways('organization', 'badge')).toEqual({ expose: ['trpc'], api: undefined });
		expect(ways('topic', 'badge')).toEqual({ expose: undefined, api: false });
	});
	it('nothing to say when no end hides one the project generates, or an end has none at all', () => {
		expect(ways('organization', 'contact')).toEqual({ expose: undefined, api: undefined });
		expect(ways('organization', 'vault')).toEqual({ expose: undefined, api: undefined });
		expect(ways('topic', 'organization', 'paths:\n  entities: entities\n')).toEqual({ expose: undefined, api: undefined });
	});
	it('and each generates', () => {
		const root = hiddenEnds();
		for (const [from, to] of [['topic', 'organization'], ['topic', 'badge'], ['organization', 'vault']] as const) writeRelationship(root, link(from, to));
		grantEverything(root);
		const r = spawnSync('bun', [CLI, 'entity', 'new', '--all', '--force'], { cwd: root, encoding: 'utf8' });
		expect(`exit ${r.status}\n${r.status === 0 ? '' : r.stdout + r.stderr}`).toBe('exit 0\n');
		const router = fs.readFileSync(path.join(root, 'src/generated/trpc.ts'), 'utf8');
		expect(router).toContain('organizationVault');
		expect(router).not.toMatch(/topicOrganization|topicBadge/);
	});
});

describe('a taken name is refused, wherever its file sits', () => {
	it('an entity in a subfolder', () => {
		const root = mkProject();
		fs.mkdirSync(path.join(root, 'entities', 'sales'));
		fs.writeFileSync(path.join(root, 'entities', 'sales', 'deal_link.yaml'), plain('contact_opportunity', 'contact_opportunities'));
		expect(() => previewRelationship(root, link('contact', 'opportunity'))).toThrow(
			/'contact_opportunity' is taken by entities\/sales\/deal_link\.yaml/,
		);
	});
	it('a junction, by the name its `between:` gives it', () => {
		const root = mkProject();
		fs.mkdirSync(path.join(root, 'junctions'));
		fs.writeFileSync(path.join(root, 'junctions', 'j.yaml'), 'pattern: Junction\nbetween: [contact, opportunity]\n');
		expect(() => previewRelationship(root, link('contact', 'opportunity'))).toThrow(
			/'contact_opportunity' is taken by junctions\/j\.yaml/,
		);
	});
	it('a name whose index would pass 63 bytes, saying where to give a shorter one', () => {
		const long = 'a'.repeat(53);
		expect(() => previewRelationship(mkProject(), link('organization', 'topic', { through: long }))).toThrow(/`through`/);
		expect(preview(mkProject(), link('organization', 'topic', { through: 'a'.repeat(52) })).yaml.unique_indexes[0].name).toHaveLength(63);
	});
	it('an end that is no entity', () => {
		expect(() => previewRelationship(mkProject(), link('contact', 'nobody'))).toThrow(/No entity named 'nobody'/);
	});
});

describe('the files generate', () => {
	const root = mkProject();
	let out = '';
	beforeAll(() => {
		// `depot` scopes its rows by `operator_id`, and `operator` is an entity: the tenant itself as an end.
		fs.writeFileSync(path.join(root, 'entities', 'operator.yaml'), plain('operator', 'operators'));
		fs.writeFileSync(path.join(root, 'entities', 'depot.yaml'), pointing(ENTITIES.depot!, 'operator_id', 'operators'));
		const written = [
			link('contact', 'opportunity', { types: ['champion', 'blocker'] }),
			link('organization', 'organization', { types: ['partner_of', 'parent_of'] }),
			link('organization', 'topic'),
			link('meeting', 'topic'),
			link('topic', 'depot'),
			link('depot', 'operator'),
		].flatMap((req) => writeRelationship(root, req));
		expect(written).toEqual([
			'entities/contact_opportunity.yaml',
			'entities/organization_link.yaml',
			'entities/organization_topic.yaml',
			'entities/meeting_topic.yaml',
			'entities/topic_depot.yaml',
			'entities/depot_operator.yaml',
		]);
		grantEverything(root);
		const r = spawnSync('bun', [CLI, 'entity', 'new', '--all', '--force'], { cwd: root, encoding: 'utf8' });
		out = `exit ${r.status}\n${r.stdout}${r.stderr}`;
	});
	const read = (rel: string) => fs.readFileSync(path.join(root, 'src', rel), 'utf8');

	it('`entity new --all` accepts every one', () => {
		expect(out).toContain('exit 0\n');
		const index = (file: string) => /\bunique(?:Index)?\('(\w+)'\)\s*\.on\(([^)]*)\)/.exec(read(`modules/${file}.entity.ts`))?.slice(1);
		expect(index('contact-opportunities/contact-opportunity')).toEqual([
			'contact_opportunities_pair_uniq',
			'tCols.tenantId, tCols.contactId, tCols.opportunityId, tCols.type',
		]);
		expect(index('organization-links/organization-link')).toEqual([
			'organization_links_pair_uniq',
			'tCols.fromOrganizationId, tCols.toOrganizationId, tCols.type',
		]);
		expect(index('depot-operators/depot-operator')).toEqual(['depot_operators_pair_uniq', 'tCols.operatorId, tCols.depotId']);
	});

	it('every link with a scoped end is scoped in the relations manifest', () => {
		const manifest = read('generated/relations.ts');
		for (const table of ['contact_opportunities', 'meeting_topics', 'topic_depots', 'depot_operators']) {
			expect(manifest).toMatch(new RegExp(`tableScope\\(schema\\.${table}, \\{ tenantScoped: true`));
		}
		expect(manifest).toContain('tableScope(schema.organization_topics, UNSCOPED)');
	});
});

describe('the files generate beside a frontend that syncs, a user’s own end among them', () => {
	it('`entity new --all` accepts them, and the user’s link is neither everyone’s nor a feed', () => {
		const root = personalProject(ELECTRIC);
		// A user's rows can't be a feed (SYNC-1), so each of these says so, as the project's author has to.
		for (const name of Object.keys(PERSONAL)) {
			const file = path.join(root, 'entities', `${name}.yaml`);
			fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^(  plural: \w+)$/m, '$1\n  sync: api'));
		}
		for (const [from, to] of [['memo', 'contact'], ['photo_card', 'topic'], ['contact', 'opportunity']] as const) {
			writeRelationship(root, link(from, to));
		}
		grantEverything(root);
		const r = spawnSync('bun', [CLI, 'entity', 'new', '--all', '--force'], { cwd: root, encoding: 'utf8' });
		expect(`exit ${r.status}\n${r.stderr}`).toStartWith('exit 0\n');

		const manifest = fs.readFileSync(path.join(root, 'src/generated/relations.ts'), 'utf8');
		expect(manifest).toMatch(/tableScope\(schema\.memo_contacts, \{ tenantScoped: true, tenantColumn: 'tenantId', softDelete: false, userTracking: true \}/);
		expect(manifest).toMatch(/tableScope\(schema\.photo_card_topics, \{ tenantScoped: false, softDelete: false, userTracking: true \}/);
		const feeds = fs.readFileSync(path.join(root, 'src/generated/sync/feeds.ts'), 'utf8');
		expect(feeds).toContain("id: 'contact_opportunities'");
		expect(feeds).not.toMatch(/memo_contacts|photo_card_topics/);
	});
});
