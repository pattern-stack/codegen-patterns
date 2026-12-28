/**
 * The lines the access message prints are the lines that fix the config (ACCESS-2c-1). Each case takes a config as an
 * author might have it, reads the printed message the way a person does ("after line 14", "line 31 becomes"), puts the
 * lines into the text, and derives the project again: nothing is ungranted, no comment is lost, and the roles the
 * message named are the ones that got the permissions.
 */
import { describe, expect, it } from 'bun:test';
import yaml from 'yaml';

import { addToAccessList, applyAccessEdits, setInBlock } from '../../cli/shared/access-edit';
import { DEFAULT_ACCESS_YAML } from '../../cli/shared/init-scaffold';
import type { AccessAddition } from '../../derived/access';
import { ENTITY, WHOEVER, comments, derive as deriveProject, difference, paste, said, type Way } from './_access-fix';

const NEW_ENTITIES = { invoice: ENTITY('invoice'), contact: ENTITY('contact', 'permissions: [merge]\n') };
const derive = (config: string, entities: Record<string, string> = NEW_ENTITIES, installed: string[] = []) => deriveProject(config, entities, installed);

const grants = (o: { grants?: string; roles?: string; tail?: string } = {}) => `# the app's config
access:
  default_role: guest
  grant_sets:
    browse: { about: See what is public., grants: [{ entity: contact, actions: [read] }] } # a set on one line
    do_the_work:
      about: Do the work.
${o.grants ?? '      grants:\n        - { context: work, actions: [read, create, update, delete] } # all of it\n        # and nothing else'}
  roles:
${o.roles ?? '    guest: { about: Looks around., grants: [browse] }\n    member: { about: Works., grants: [do_the_work] }\n    admin: { about: Runs it., includes: [member] }'}
${o.tail ?? ''}
contexts:
  # the one context
  work:
    grant_children_automatically: true
`;

const NOBODY = 'project.archive';
const WITH_NOBODY = { ...NEW_ENTITIES, project: ENTITY('project', 'permissions: [archive]\n') };

/** The everyday set is the last thing in the file. */
const setsLast = (list: string) => `contexts: { work: { grant_children_automatically: true } }
access:
  roles:
    member: { about: Works., grants: [do_the_work] }
  grant_sets:
    do_the_work:
      about: Do the work.
      grants:${list}`;

const CONFIGS: Record<string, { config: string; entities?: Record<string, string> }> = {
	"init's": { config: `runtime: package\n${DEFAULT_ACCESS_YAML}` },
	'a set with its list on one line': { config: grants({ grants: '      grants: [{ context: work, actions: [read, create, update, delete] }] # all of it' }) },
	"dashes at the key's column": { config: grants({ grants: '      grants:\n      - { context: work, actions: [read, create, update, delete] }\n      # a note' }) },
	'dashes further in': { config: grants({ grants: '      grants:\n              - { context: work, actions: [read, create, update, delete] }' }) },
	'items over several lines': { config: grants({ grants: '      grants:\n        - context: work\n          actions:\n            - read\n            - create\n            - update\n            - delete\n' }) },
	'Windows line endings': { config: grants().replaceAll('\n', '\r\n') },
	'no line ending at the end': { config: grants().trimEnd() },
	'Windows line endings and none at the end': { config: grants().trimEnd().replaceAll('\n', '\r\n') },
	'the same, the list last in the file': { config: setsLast('\n        - { context: work, actions: [read, create, update, delete] } # all of it').replaceAll('\n', '\r\n') },
	'the same, the last list on one line': { config: setsLast(' [{ context: work, actions: [read, create, update, delete] }]').replaceAll('\n', '\r\n') },
	"a role's own list": { config: grants({ roles: '    guest: { about: Looks around., grants: [browse] }\n    member:\n      about: Works.\n      grants:\n        - { entity: account, actions: [read, create, update, delete] }\n    admin: { about: Runs it., includes: [member] }' }), entities: { ...NEW_ENTITIES, account: ENTITY('account') } },
	'`nobody` already, a line each': { config: grants({ tail: `  nobody:\n    - ${NOBODY} # on purpose\n` }), entities: WITH_NOBODY },
	'`nobody` already, on one line': { config: grants({ tail: `  nobody: [${NOBODY}] # on purpose\n` }), entities: WITH_NOBODY },
	'`nobody` already, on several lines': { config: grants({ tail: `  nobody: [\n    ${NOBODY},\n  ]\n` }), entities: WITH_NOBODY },
	"an anchor on the last item": { config: grants({ grants: '      grants:\n        - &everything { context: work, actions: [read, create, update, delete] } # all of it' }) },
	'a comment between the dash and the last item': {
		config: grants({ grants: '      grants:\n        - # the work - all of it\n          { context: work, actions: [read, create, update, delete] }' }),
	},
	'`nobody`, empty': { config: grants({ tail: '  nobody: []\n' }) },
};

describe('the printed lines are the fix', () => {
	const cases = Object.entries(CONFIGS).flatMap(([name, c]) => (['grant', 'nobody'] as Way[]).map((way) => [name, way, c] as const));
	it.each(cases)('%s, by %s', async (_name, way, { config, entities }) => {
		const before = await derive(config, entities);
		const fix = before.fix!;
		expect(fix.ungranted).toContain('invoice.read');
		expect(fix.ungranted).toContain('contact.merge');

		const pasted = paste(config, fix.text, way);
		// What the message says is what codegen would write.
		expect(pasted).toBe(applyAccessEdits(config, fix[way].map((a) => a.edit!)));
		expect(yaml.parseDocument(pasted).errors).toEqual([]);
		for (const comment of comments(config)) expect(comments(pasted)).toContain(comment);
		// Every line ends as the file's lines do, and the last as it did.
		if (config.includes('\r')) expect(pasted.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
		else expect(pasted).not.toContain('\r');
		expect(pasted.endsWith('\n')).toBe(config.endsWith('\n'));

		const after = await derive(pasted, entities);
		expect(after.issues.filter((i) => i.rule !== 'unused')).toEqual([]);
		expect(after.fix).toBeUndefined();
		if (way === 'nobody') {
			expect(after.table.nobody).toEqual([...before.table.nobody, ...fix.ungranted]);
			return;
		}
		// The roles the message names, and no other: a guest never gets a new entity.
		for (const permission of fix.ungranted) {
			const roles = after.table.roles.filter((r) => r.permissions.includes(permission)).map((r) => r.name);
			expect(roles).toEqual(before.fix!.grant[0]!.roles);
			expect(roles).not.toContain('guest');
		}
	});

	it('an app with no `access:` block pastes a whole one, which grants everything to whoever signs in', async () => {
		const config = 'runtime: package\npaths:\n  entities: entities';
		const before = await derive(config);
		const message = before.fix!.text;
		const block = message.slice(message.indexOf('\n\n# Who can do what'));
		const after = await derive(config + block);
		expect(after.issues).toEqual([]);
		expect(after.table.defaultRole).toBe('member');
		for (const role of after.table.roles) expect(role.permissions).toEqual(before.fix!.ungranted);
		expect(applyAccessEdits(config, [before.fix!.grant[0]!.edit!])).toBe(config + block);
		const windows = (text: string) => text.replaceAll('\n', '\r\n');
		expect(applyAccessEdits(windows(config), [before.fix!.grant[0]!.edit!])).toBe(windows(config + block));
	});

	it('an app with only installed entities keeps its own `contexts:`: a second one would break the file', async () => {
		const entities = { connection: ENTITY('connection', 'generate: { writes: false }\n') };
		const installed = ['src/modules/connections/connections-auth.module.ts', 'src/modules/connections/connection-store.ts'];
		const sales = 'contexts:\n  sales:\n    grant_children_automatically: true\n';
		for (const config of ['runtime: vendored\n', `runtime: vendored\n${sales}`, 'runtime: package\n', `runtime: package\n${sales}`]) {
			const { fix } = await derive(config, entities, installed);
			// It doesn't promise what the block doesn't give.
			expect(fix!.text).toContain('could do before, which is\neverything, but for what auth-integrations brought (under nobody, at the end).');
			const after = await derive(applyAccessEdits(config, [fix!.grant[0]!.edit!]), entities, installed);
			expect(after.issues.filter((i) => i.rule !== 'unused')).toEqual([]);
			expect(after.table.nobody).toEqual(['connection.read']);
		}
	});

	it("what an install brought goes under `nobody`, whichever way the rest goes, with what the install's author should know", async () => {
		const entities = { ...NEW_ENTITIES, connection: ENTITY('connection', 'generate: { writes: false }\n') };
		const installed = ['src/modules/connections/connections-auth.module.ts', 'src/modules/connections/connection-store.ts'];
		const ofConnection = ['connection.read'];
		// The starter's files are the app's own in package mode too: they say it is there, whatever `subsystems.install` lists.
		const blocks = ['', DEFAULT_ACCESS_YAML];
		for (const config of ['vendored', 'package'].flatMap((mode) => blocks.map((block) => `runtime: ${mode}\n${block}`))) {
			const { fix } = await derive(config, entities, installed);
			const pasted = applyAccessEdits(config, fix!.grant.map((a) => a.edit!));
			expect(pasted).toContain('# connection.disconnect to end one. Take them out of this list, and grant them to whoever uses that page. Each reaches');
			const after = await derive(pasted, entities, installed);
			expect(after.issues.filter((i) => i.rule !== 'unused')).toEqual([]);
			expect(after.table.nobody).toEqual(ofConnection);
			expect(after.table.roles.find((r) => r.name === 'member')!.permissions).toContain('contact.merge');
		}
	});

	it('a base that grants its kinds is one line, not one for each kind', async () => {
		const entities = {
			document: 'entity: { name: document, plural: documents }\ndiscriminator: kind\nfields:\n  kind: { type: enum, choices: [memo], required: true }\n',
			memo: 'entity: { name: memo, plural: memos }\ninherits: document\nfields:\n  body: { type: string, required: true }\n',
		};
		const { fix } = await derive(CONFIGS["init's"]!.config, entities);
		expect(fix!.grant[0]!.items).toEqual(['{ entity: document, actions: [read, update, delete] }', '{ entity: memo, actions: [create] }']);
		const after = await derive(applyAccessEdits(CONFIGS["init's"]!.config, [fix!.grant[0]!.edit!]), entities);
		expect(after.issues.filter((i) => i.rule === 'coverage')).toEqual([]);
	});
});

describe('the default role is who somebody is when nothing is known about them', () => {
	const config = `access:
  default_role: guest
  grant_sets:
    browse:
      about: See what is public.
      grants:
        - { entity: post, actions: [read] }
    do_the_work:
      about: Do the work.
      grants:
        - { entity: invoice, actions: [WORK] }
  roles:
    guest: { about: Looks around., grants: [browse] }
    member: { about: Works., includes: [guest], grants: [do_the_work] }
`;
	const readOnly = 'generate: { writes: false }\n';
	const rows: [string, string, Record<string, string>, string][] = [
		// Only `browse` says anything about posts.
		["a post's own action", 'read, create, update, delete', { post: ENTITY('post', `${readOnly}permissions: [publish]\n`), invoice: ENTITY('invoice') }, 'post.publish'],
		// Only `browse` names a read: members read through guest.
		['a read-only entity, where the everyday set names only the writes', 'create, update, delete', { post: ENTITY('post', readOnly), invoice: ENTITY('invoice'), audit_entry: ENTITY('audit_entry', readOnly) }, 'audit_entry.read'],
	];
	it.each(rows)('%s is not given to whoever signs up', async (_what, work, entities, permission) => {
		const source = config.replace('WORK', work);
		const { fix } = await derive(source, entities);
		expect(fix!.ungranted).toContain(permission);
		expect(fix!.grant.map((a) => [a.under, a.roles])).toEqual([['access.grant_sets.do_the_work.grants', ['member']]]);
		const { table } = await derive(paste(source, fix!.text, 'grant'), entities);
		expect(table.roles.filter((r) => r.permissions.includes(permission)).map((r) => r.name)).toEqual(['member']);
	});

	it('when its list is the only one, that is where they go, and the message names it', async () => {
		const { fix } = await derive('access:\n  default_role: guest\n  roles:\n    guest:\n      about: Looks around.\n      grants:\n        - { entity: post, actions: [read] }\n', {
			post: ENTITY('post', readOnly),
			invoice: ENTITY('invoice', readOnly),
		});
		expect(fix!.text).toContain('The role guest then has them. guest is the default role, so everybody who signs in does.');
	});
});

// The lines are chosen, and what they do is said, from the table with them in it. So each of these compares the message
// with the real difference: the project as it was, and as it is with the lines pasted.
describe('the message says who gets what, and no more people than it says get it', () => {
	const ALL = 'read, create, update, delete';
	const READ_ONLY = 'generate: { writes: false }\n';
	/** A set or a role a line, `name: grants`, each grant `entity: actions`. */
	const app = (o: { defaultRole?: string | null; sets: Record<string, string>; roles: Record<string, string>; contexts?: string }) =>
		`access:\n${o.defaultRole === null ? '' : `  default_role: ${o.defaultRole ?? 'guest'}\n`}  grant_sets:\n` +
		Object.entries(o.sets).map(([name, lines]) => `    ${name}:\n      about: A set.\n      grants:${lines.startsWith('&') || lines.startsWith('*') ? ' ' : '\n'}${lines}\n`).join('') +
		`  roles:\n${Object.entries(o.roles).map(([name, rest]) => `    ${name}: { about: A role., ${rest} }\n`).join('')}${o.contexts ?? ''}`;
	const line = (entity: string, actions = ALL) => `        - { entity: ${entity}, actions: [${actions}] }`;
	const guestAndMember = { guest: 'grants: [browse]', member: 'grants: [do_the_work]' };
	const family = (writes = '') => ({
		asset: `entity: { name: asset, plural: assets }\ndiscriminator: kind\n${writes}fields:\n  kind: { type: enum, choices: [image, upload], required: true }\n`,
		image: `entity: { name: image, plural: images }\ninherits: asset\n${writes}fields:\n  caption: { type: string, required: true }\n`,
	});
	const others = { comment: ENTITY('comment'), invoice: ENTITY('invoice') };
	const salary = { salary: ENTITY('salary') };

	const SHAPES: Record<string, { config: string; entities: Record<string, string>; gets: Record<string, string[]> }> = {
		'guests write comments, members work: a tie': {
			config: app({ sets: { browse: line('comment'), do_the_work: line('invoice') }, roles: guestAndMember }),
			entities: { ...others, ...salary },
			gets: { member: ['salary'] },
		},
		'the same, the sets the other way round': {
			config: app({ sets: { do_the_work: line('invoice'), browse: line('comment') }, roles: guestAndMember }),
			entities: { ...others, ...salary },
			gets: { member: ['salary'] },
		},
		'members do not delete, and admin has the delete alone': {
			config: app({
				sets: { browse: line('comment'), do_the_work: line('invoice', 'read, create, update') },
				roles: { ...guestAndMember, admin: 'includes: [member], grants: [{ entity: invoice, actions: [delete] }]' },
			}),
			entities: { ...others, ...salary },
			gets: { member: ['salary'], admin: ['salary'] },
		},
		'guest is included by member, and has more actions': {
			config: app({ sets: { browse: `${line('comment')}\n${line('invoice', 'read')}`, do_the_work: line('invoice', 'create, update, delete') }, roles: { guest: 'grants: [browse]', member: 'includes: [guest], grants: [do_the_work]' } }),
			entities: { ...others, ...salary },
			gets: { member: ['salary'] },
		},
		'two sets share their list by an anchor': {
			config: app({
				sets: { do_the_work: `&all\n${line('invoice')}`, agency: '*all', browse: line('comment') },
				roles: { guest: 'grants: [browse]', member: 'grants: [do_the_work]', partner: 'grants: [agency]' },
			}),
			entities: { ...others, ...salary },
			gets: { member: ['salary'], partner: ['salary'] },
		},
		'guests share the members’ list by an anchor, and admin has one of its own': {
			config: app({
				sets: { do_the_work: `&all\n${line('invoice')}`, browse: '*all', manage: line('comment') },
				roles: { ...guestAndMember, admin: 'grants: [manage]' },
			}),
			entities: { ...others, ...salary },
			gets: { admin: ['salary'] },
		},
		'guest reaches the members’ list by an include': {
			config: app({ sets: { do_the_work: line('invoice'), manage: line('comment') }, roles: { member: 'grants: [do_the_work]', guest: 'includes: [member]', admin: 'grants: [manage]' } }),
			entities: { ...others, ...salary },
			gets: { admin: ['salary'] },
		},
		'a base goes over a kind only admin has: the list that gives no more is taken': {
			config: app({ sets: { do_the_work: line('invoice'), manage: line('image') }, roles: { guest: 'grants: [{ entity: invoice, actions: [read] }]', member: 'grants: [do_the_work]', admin: 'grants: [manage]' } }),
			entities: { invoice: ENTITY('invoice'), ...family() },
			gets: { admin: ['asset'] },
		},
		'a base goes over a kind guests read: never the guests, and what else comes is said': {
			config: app({ sets: { browse: line('image', 'read'), do_the_work: line('invoice') }, roles: guestAndMember }),
			entities: { invoice: ENTITY('invoice'), ...family(READ_ONLY) },
			gets: { member: ['asset', 'image'] },
		},
		'a base over a kind, and a new entity, in one paste': {
			config: app({ sets: { browse: line('comment'), do_the_work: line('invoice'), manage: line('image') }, roles: { ...guestAndMember, admin: 'grants: [manage]' } }),
			entities: { ...others, ...family(), ...salary },
			gets: { member: ['salary'], admin: ['asset'] },
		},
		'a context covers the entity, but not the action it declares': {
			config: app({
				sets: { browse: line('comment'), do_the_work: `        - { context: work, actions: [${ALL}] }` },
				roles: guestAndMember,
				contexts: 'contexts: { work: { grant_children_automatically: true } }\n',
			}),
			entities: { comment: ENTITY('comment'), report: ENTITY('report', 'permissions: [send]\n').replace('plural: reports', 'plural: reports\n  context: work') },
			gets: { member: ['report'] },
		},
		'a part of an owner somebody has, with an action of its own': {
			config: app({ sets: { browse: line('comment'), do_the_work: line('invoice') }, roles: guestAndMember }),
			entities: {
				...others,
				invoice_note: ENTITY('invoice_note', 'permissions: [delete]\nrelationships: { invoice: { type: part_of, target: invoice, foreign_key: invoice_id, inverse: notes } }\n'),
			},
			gets: { member: ['invoice_note'] },
		},
		// Somebody works with a list that only adds, and with one that only changes.
		'members only create, guests write comments': {
			config: app({ sets: { browse: line('comment'), do_the_work: line('invoice', 'create') }, roles: guestAndMember }),
			entities: { comment: ENTITY('comment'), invoice: ENTITY('invoice'), ...salary },
			gets: { member: ['invoice', 'salary'] },
		},
		'members only update, guests write comments': {
			config: app({ sets: { browse: line('comment'), do_the_work: line('invoice', 'update') }, roles: guestAndMember }),
			entities: { ...others, ...salary },
			gets: { member: ['invoice', 'salary'] },
		},
		// The three numbers of the score, each deciding alone: the partners' list is first in the file.
		'the list that names more of these actions, on something else': {
			config: app({ sets: { browse: line('comment'), look: line('invoice', 'read'), do_the_work: line('invoice') }, roles: { ...guestAndMember, partner: 'grants: [look]' } }),
			entities: { ...others, ...salary },
			gets: { member: ['salary'] },
		},
		'then the list that has the rest of this entity': {
			config: app({ sets: { browse: line('comment'), look: line('invoice'), do_the_work: line('contact') }, roles: { ...guestAndMember, partner: 'grants: [look]' } }),
			entities: { ...others, contact: ENTITY('contact', 'permissions: [merge]\n') },
			gets: { member: ['contact'] },
		},
		'then the list that names more actions at all': {
			config: app({ sets: { browse: line('comment'), look: line('invoice', 'read'), do_the_work: line('invoice') }, roles: { ...guestAndMember, partner: 'grants: [look]' } }),
			entities: { ...others, audit_entry: ENTITY('audit_entry', READ_ONLY) },
			gets: { member: ['audit_entry'] },
		},
		'a new base over a kind with all four actions, for two roles': {
			config: app({ defaultRole: 'member', sets: { do_the_work: line('invoice'), browse: line('image') }, roles: { member: 'grants: [do_the_work]', agency: 'grants: [browse]', admin: 'includes: [member]' } }),
			entities: { invoice: ENTITY('invoice'), ...family() },
			gets: { agency: ['asset'] },
		},
		'the same, where only the everyday list is left': {
			config: app({ defaultRole: 'agency', sets: { browse: line('image'), do_the_work: line('invoice') }, roles: { agency: 'grants: [browse]', member: 'grants: [do_the_work]', admin: 'includes: [member]' } }),
			entities: { invoice: ENTITY('invoice'), ...family() },
			gets: { member: ['asset', 'image'], admin: ['asset', 'image'] },
		},
		'a new base over a new kind and one members have': {
			config: app({ sets: { browse: line('comment'), do_the_work: `${line('invoice')}\n${line('image')}` }, roles: guestAndMember }),
			entities: { ...others, ...family(), clip: `entity: { name: clip, plural: clips }\ninherits: asset\nfields:\n  caption: { type: string, required: true }\n`, asset: family().asset.replace('[image, upload]', '[image, clip, upload]') },
			gets: { member: ['asset', 'clip'] },
		},
		'only the guests have a list': {
			config: app({ sets: { browse: line('comment') }, roles: { guest: 'grants: [browse]' } }),
			entities: { comment: ENTITY('comment'), ...salary },
			gets: { guest: ['salary'] },
		},
		'the app’s own list says nothing about people': {
			config: app({ defaultRole: 'member', sets: { sweep: line('comment'), do_the_work: line('invoice') }, roles: { system: 'grants: [sweep]', member: 'grants: [do_the_work]' } }),
			entities: { ...others, ...salary },
			gets: { member: ['salary'] },
		},
	};

	it.each(Object.entries(SHAPES))('%s', async (_name, { config, entities, gets }) => {
		const before = await derive(config, entities);
		expect(before.issues.every((i) => i.rule === 'coverage')).toBe(true);
		const after = await derive(paste(config, before.fix!.text, 'grant'), entities);
		expect(after.issues).toEqual([]);
		const real = difference(before, after);
		expect(said(before.fix!.text, before)).toEqual(real);
		expect(Object.fromEntries(Object.entries(real).map(([role, gained]) => [role, [...new Set(gained.map((p) => p.split('.')[0]!))]]))).toEqual(gets);
	});

	it('what a base’s line gives beside is named, with the way to keep its kinds apart', async () => {
		const { config, entities } = SHAPES['a base goes over a kind guests read: never the guests, and what else comes is said']!;
		const { fix } = await derive(config, entities);
		expect(fix!.grant[0]!.also).toEqual([{ role: 'member', permissions: ['image.read'], because: 'asset passes its grants on' }]);
		expect(fix!.text).toContain(
			'The role member then has them.\nmember then also has image.read: asset passes its grants on.\n' +
				'To keep a base and its kinds apart, write `access: { grant_children_automatically: false }` on the base first, and run this again.',
		);
	});

	it('every role and every permission is named, not the first of each', async () => {
		const { config, entities } = SHAPES['the same, where only the everyday list is left']!;
		const { fix } = await derive(config, entities);
		expect(fix!.text).toContain(
			'The roles member and admin then have them.\n' +
				'member then also has image.read, image.create, image.update, image.delete: asset passes its grants on.\n' +
				'admin then also has image.read, image.create, image.update, image.delete: asset passes its grants on.\n',
		);
	});

	it('a kind that is listed as missing and gets no line of its own is said to come with the base’s', async () => {
		const { config, entities } = SHAPES['a new base over a new kind and one members have']!;
		const { fix } = await derive(config, entities);
		expect(fix!.grant[0]!.items).toEqual([`{ entity: asset, actions: [${ALL}] }`]);
		expect(fix!.text).toContain('They cover clip.read, clip.create, clip.update, clip.delete too: asset passes its grants on.\nThe role member then has them.');
	});

	it('a set no role uses is never the place, wherever it stands', async () => {
		const sets = { spare: line('invoice'), do_the_work: line('invoice', 'read') };
		// Only the app itself holds a list.
		const { fix } = await derive(app({ defaultRole: 'member', sets, roles: { system: 'grants: [do_the_work]', member: 'grants: []' } }), { invoice: ENTITY('invoice'), ...salary });
		expect(fix!.grant.map((a) => [a.under, a.roles])).toEqual([['access.grant_sets.do_the_work.grants', ['system']]]);
		// Nobody does.
		const none = await derive(app({ defaultRole: 'member', sets, roles: { member: 'grants: []' } }), { invoice: ENTITY('invoice') });
		expect(none.fix!.grant.map((a) => [a.under, a.why])).toEqual([['the grants of a role', 'No role is granted anything yet, so no list says who these are for.']]);
	});

	it('what the `system` role gets by being declared is not said of the lines beside it', async () => {
		const config = `runtime: vendored\n` + app({ defaultRole: 'member', sets: { do_the_work: line('comment'), manage: line('invoice') }, roles: { member: 'grants: [do_the_work]', admin: 'grants: [manage]' } });
		const { fix } = await derive(config, { ...others, ...salary }, ['src/shared/subsystems/events/events.module.ts']);
		expect(fix!.grant.map((a) => [a.under, a.roles, a.also])).toEqual([
			['access.grant_sets.manage.grants', ['admin'], undefined],
			['access.roles', [], undefined],
		]);
		expect(fix!.text).toContain('The role admin then has them.\n');
	});

	it('a list that is an alias: the place is the list with the anchor, where a line can go', async () => {
		const config = `access:
  default_role: guest
  roles:
    guest: { about: Looks around., grants: [${line('comment').trim().slice(2)}] }
    member:
      about: Works.
      grants: &all
${line('invoice')}
    partner: { about: Works for them., grants: [agency] }
  grant_sets:
    agency: { about: The members' own., grants: *all }
`;
		const before = await derive(config, { ...others, ...salary });
		const { fix } = before;
		expect(fix!.grant.map((a) => [a.under, a.roles])).toEqual([['access.roles.member.grants', ['member', 'partner']]]);
		expect(fix!.text).toContain(`In codegen.config.yaml, after line 8, in access.roles.member.grants:\n\n${line('salary')}\n\nThe roles member and partner then have them.`);
		const pasted = paste(config, fix!.text, 'grant');
		expect(pasted).toBe(config.replace(line('invoice'), `${line('invoice')}\n${line('salary')}`));
		const after = await derive(pasted, { ...others, ...salary });
		expect(after.issues).toEqual([]);
		expect(said(fix!.text, before)).toEqual(difference(before, after));
	});

	it('a set that is an alias whole: the same', async () => {
		const config = `access:
  default_role: guest
  roles:
    guest: { about: Looks around., grants: [${line('comment').trim().slice(2)}] }
    member: &works
      about: Works.
      grants:
${line('invoice')}
    partner: { about: Works for them., grants: [agency] }
  grant_sets:
    agency: *works
`;
		const { fix } = await derive(config, { ...others, ...salary });
		expect(fix!.grant.map((a) => [a.under, a.roles])).toEqual([['access.roles.member.grants', ['member', 'partner']]]);
		expect((await derive(paste(config, fix!.text, 'grant'), { ...others, ...salary })).issues).toEqual([]);
	});

	it('with no default role, a list and its alias are named once', async () => {
		const config = app({
			defaultRole: null,
			sets: { do_the_work: `&all\n${line('invoice')}`, agency: '*all', browse: line('comment') },
			roles: { guest: 'grants: [browse]', member: 'grants: [do_the_work, agency]' },
		});
		const { fix } = await derive(config, { ...others, ...salary });
		expect(fix!.grant[0]!.why!.split('\n').slice(1)).toEqual(['  access.grant_sets.do_the_work.grants: member has it', '  access.grant_sets.browse.grants: guest has it']);
	});

	it('with no default role, nobody says who is least known: between lists of different roles none is chosen, and it says so', async () => {
		const sets = { browse: line('comment'), do_the_work: line('invoice') };
		const { fix } = await derive(app({ defaultRole: null, sets, roles: { ...guestAndMember, admin: 'includes: [member]' } }), { ...others, ...salary });
		expect(fix!.grant).toEqual([
			{
				under: 'the grants of a role',
				items: [`{ entity: salary, actions: [${ALL}] }`],
				roles: [],
				why:
					"No default_role is named, so codegen can't tell which of these lists they are for:\n" +
					'  access.grant_sets.browse.grants: guest has it\n' +
					'  access.grant_sets.do_the_work.grants: member and admin have it',
				edit: null,
			},
		]);
		expect(fix!.text).toContain(`Grant them.\n${fix!.grant[0]!.why}\nIn codegen.config.yaml, in the grants of a role:\n\n- { entity: salary, actions: [${ALL}] }\n\nOr say`);
		// One role, or two lists of the same roles: there is nothing to choose between.
		const one = await derive(app({ defaultRole: null, sets, roles: { member: 'grants: [browse, do_the_work]' } }), { ...others, ...salary });
		expect(one.fix!.grant[0]!.roles).toEqual(['member']);
	});

	it('with no list chosen, what the lines bring besides is said: whichever list they go in, nothing else comes', async () => {
		const sets = { do_the_work: line('invoice'), manage: line('image') };
		const config = app({ defaultRole: null, sets, roles: { member: 'grants: [do_the_work]', admin: 'includes: [member], grants: [manage]' } });
		const entities = { invoice: ENTITY('invoice'), ...family() };
		const before = await derive(config, entities);
		const { fix } = before;
		expect(fix!.text).toContain(
			`In codegen.config.yaml, in the grants of a role:\n\n- { entity: asset, actions: [${ALL}] }\n\n` +
				'Whoever gets them then also has image.read, image.create, image.update, image.delete: asset passes its grants on.\n' +
				'To keep a base and its kinds apart, write `access: { grant_children_automatically: false }` on the base first, and run this again.\n',
		);
		const claimed = said(fix!.text, before)[WHOEVER]!;
		for (const [set, roles] of Object.entries({ do_the_work: ['admin', 'member'], manage: ['admin'] })) {
			const edit = addToAccessList(config, ['access', 'grant_sets', set, 'grants'], [{ items: fix!.grant[0]!.items }])!;
			const after = await derive(applyAccessEdits(config, [edit]), entities);
			expect(after.issues).toEqual([]);
			const gained = difference(before, after);
			expect(Object.keys(gained).sort()).toEqual(roles);
			for (const permission of Object.values(gained).flat()) expect(claimed).toContain(permission);
		}
	});

	it.each([
		['the default role', 'access.default_role', (config: string) => config.replace('default_role: guest', 'default_role: gest')],
		['the members’ set', 'access.roles.member.grants[0]', (config: string) => config.replace('member: { about: A role., grants: [do_the_work]', 'member: { about: A role., grants: [do_teh_work]')],
	])('a misspelled name of %s comes first: until it is right, the lines have no place', async (_what, at, misspell) => {
		const right = app({ sets: { browse: line('comment'), do_the_work: line('invoice') }, roles: guestAndMember });
		const config = misspell(right);
		expect(config).not.toBe(right);
		const entities = { ...others, ...salary };
		const { fix } = await derive(config, entities);
		expect(fix!.first).toEqual([at]);
		expect(fix!.text).toStartWith(
			`Correct ${at} first, and run this again. Until then codegen can't tell who is granted what, so it doesn't say which list the lines go in.\n\nno role is granted these`,
		);
		expect(fix!.grant.map((a) => [a.under, a.roles, a.edit])).toEqual([['the grants of a role', [], null]]);
		// Corrected, they go to the members.
		const corrected = await derive(right, entities);
		expect(corrected.fix!.first).toBeUndefined();
		expect(corrected.fix!.grant.map((a) => a.roles)).toEqual([['member']]);
	});

	describe('a new base over a kind that `nobody` may have', () => {
		const config = `${app({ sets: { browse: line('comment'), do_the_work: line('invoice') }, roles: guestAndMember })}  nobody: [image.read, image.create, image.update, image.delete]\n`;
		const entities = { ...others, ...family() };
		const kinds = 'image.read, image.create, image.update, image.delete';

		it('the message says where the next run stops, and that is where it does', async () => {
			const { fix } = await derive(config, entities);
			expect(fix!.text).toContain(
				`member then also has ${kinds}: asset passes its grants on.\n` +
					`access.nobody lists ${kinds}, so generation stops there next, unless you take them out of that list too.\n` +
					'To keep a base and its kinds apart, ',
			);
			const pasted = paste(config, fix!.text, 'grant');
			const after = await derive(pasted, entities);
			expect(after.issues.map((i) => i.message.split(', but')[0])).toEqual(kinds.split(', ').map((p) => `lists ${p} as granted to nobody`));
			// Taken out of that list too, it generates.
			expect((await derive(pasted.replace(/ {2}nobody: .*\n/, ''), entities)).issues).toEqual([]);
		});

		it('kept apart first, the next message is the last, and still nobody has the kind', async () => {
			const apart = { ...entities, asset: entities.asset.replace('discriminator: kind\n', 'discriminator: kind\naccess: { grant_children_automatically: false }\n') };
			const { fix } = await derive(config, apart);
			expect(fix!.text).not.toContain('access.nobody lists');
			const after = await derive(paste(config, fix!.text, 'grant'), apart);
			expect(after.issues).toEqual([]);
			expect(after.table.nobody).toEqual(kinds.split(', '));
		});
	});
});

describe('the `system` role is one more of the same edits', () => {
	// Four spaces, as an author may have it; events are installed, and nothing declares the role they run as.
	const four = `runtime: vendored
access:
    default_role: member
    grant_sets:
        do_the_work:
            about: Do the work.
            grants:
                - { entity: account, actions: [read, create, update, delete] }
    roles:
        member:
            about: Works.
            grants: [do_the_work]
    nobody: [project.archive] # on purpose
`;
	const installed = ['src/shared/subsystems/events/events.module.ts'];
	const account = { account: ENTITY('account') };
	const project = { project: ENTITY('project', 'permissions: [archive]\n') };

	it('alone: indented as its neighbours are, and the project generates', async () => {
		const config = four.replace('    nobody: [project.archive] # on purpose\n', '');
		const { fix } = await derive(config, account, installed);
		expect(fix!.text).toStartWith("event handlers run as the role 'system', which is not declared, so they hold no permission. Declare it, and grant it what they do.\n\nIn codegen.config.yaml, after line 12, in access.roles:\n\n        system:\n            about:");
		const after = await derive(paste(config, fix!.text, 'grant'), account, installed);
		expect(after.issues).toEqual([]);
		expect(after.table.roles.find((r) => r.name === 'system')!.permissions).toHaveLength(4);
	});

	it.each(['grant', 'nobody'] as Way[])('beside an ungranted entity, by %s: pasted in the order printed, both are right', async (way) => {
		const entities = { ...account, ...project };
		const { fix, issues } = await derive(four, entities, installed);
		expect(issues.map((i) => i.at)).toEqual(['project', 'access.roles']);
		const pasted = paste(four, fix!.text, way);
		expect(yaml.parseDocument(pasted).errors).toEqual([]);
		const after = await derive(pasted, entities, installed);
		expect(after.issues).toEqual([]);
		expect(after.table.nobody).toContain('project.archive');
		if (way === 'grant') expect(fix!.text).toContain('The roles member and system then have them.');
	});

	it('a set no role has is not `system`’s either: the way that says nobody has its permissions would give them to it', async () => {
		const config = four.replace('grants: [do_the_work]', 'grants: [{ entity: project, actions: [read, create, update, delete] }]');
		const entities = { ...account, ...project };
		const before = await derive(config, entities, installed);
		expect(before.fix!.ungranted).toContain('account.read');
		for (const way of ['grant', 'nobody'] as Way[]) {
			const after = await derive(paste(config, before.fix!.text, way), entities, installed);
			expect([way, after.issues]).toEqual([way, []]);
			expect(after.table.roles.find((r) => r.name === 'system')!.permissions).toEqual([]);
		}
	});

	it('where there is no `nobody:` yet, both go after the same line, and the role is still a role', async () => {
		const config = four.replace('    nobody: [project.archive] # on purpose\n', '');
		const entities = { ...account, ...project };
		const { fix } = await derive(config, entities, installed);
		expect(fix!.nobody.map((a) => [a.under, a.edit!.line])).toEqual([['access.nobody', 13], ['access.roles', 13]]);
		const after = await derive(paste(config, fix!.text, 'nobody'), entities, installed);
		expect(after.issues).toEqual([]);
		expect(after.table.roles.map((r) => r.name)).toEqual(['member', 'system']);
	});

	// A sync saves a record's custom fields as `system` (`synced_fields`): that warning is at `access.roles` too.
	describe('beside a sync that saves custom fields', () => {
		const synced = {
			lead: ENTITY('lead', 'eav: true\nbehaviors: [user_tracking]\n').replace('fields:', '  pattern: Integrated\nfields:'),
			field_definition: ENTITY('field_definition').replace('title:', 'entity_type: { type: string, required: true }\n  key:'),
			field_value: `entity: { name: field_value, plural: field_values }
eav_value_table: true
eav_definition_table: field_definition
fields:
  entity_id: { type: uuid, required: true }
  entity_type: { type: string, required: true }
  field_definition_id: { type: uuid, required: true }
  user_id: { type: uuid, required: true }
`,
		};
		const runs = ['src/shared/subsystems/integration/integration.module.ts'];
		const granting = (entities: string[], roles: string) => `runtime: vendored
access:
  roles:
    member:
      about: Works.
      grants:
${entities.map((e) => `        - { entity: ${e}, actions: [read, create, update, delete] }`).join('\n')}
${roles}`;
		const system = '    system: { about: What runs by itself., grants: [{ entity: lead, actions: [read, create, update, delete] }] }\n';
		const rules = (access: Awaited<ReturnType<typeof derive>>) => access.issues.map((i) => i.rule);

		it('a role that is there and may not save them is told to grant them, never to be declared again', async () => {
			const access = await derive(granting(Object.keys(synced), system), synced, runs);
			expect(rules(access)).toEqual(['synced_fields']);
			expect(access.fix).toBeUndefined();
		});

		it('with an ungranted entity too, the lines for that one are printed, and no second `system`', async () => {
			const config = granting(['lead', 'field_definition'], system);
			const { fix } = await derive(config, synced, runs);
			expect(fix!.grant.map((a) => a.under)).toEqual(['access.roles.member.grants']);
			expect(yaml.parseDocument(paste(config, fix!.text, 'grant')).errors).toEqual([]);
			expect(rules(await derive(paste(config, fix!.text, 'grant'), synced, runs))).toEqual(['synced_fields']);
		});

		it('a role that is not there is declared once', async () => {
			const config = granting(['lead', 'field_definition'], '');
			const { fix } = await derive(config, synced, runs);
			expect(fix!.grant.map((a) => a.under).sort()).toEqual(['access.roles', 'access.roles.member.grants']);
			expect(yaml.parseDocument(paste(config, fix!.text, 'grant')).errors).toEqual([]);
		});
	});
});

describe('events that do not say whose they are, in an app with tenants', () => {
	const PACKAGE = 'runtime: package\nsubsystems:\n  install: [events]\n';
	const task = { task: ENTITY('task', 'tenant_scoped: true\n') };
	const everything = `access:
  roles:
    member: { about: Works., grants: [{ entity: task, actions: [read, create, update, delete] }] }
    system: { about: The app., grants: [] }
`;
	const on = (config: string) => (yaml.parse(config) as { events: { multi_tenant: boolean } }).events.multi_tenant;

	it.each([
		['the line an install wrote', 'events:\n  backend: drizzle # the outbox\n  multi_tenant: false # one tenant\n  # extensions:\n', '  multi_tenant: true # one tenant'],
		['a block without it', 'events:\n  backend: drizzle # the outbox\n', '  multi_tenant: true'],
		['a block on one line', 'events: { backend: drizzle } # the outbox\n', 'events: { backend: drizzle, multi_tenant: true } # the outbox'],
		['a block on one line that says no', 'events: { multi_tenant: false, backend: drizzle }\n', 'events: { multi_tenant: true, backend: drizzle }'],
		['no block at all', '', 'events:\n  multi_tenant: true'],
	])('%s: an edit of the block that is there, never a second one', async (_what, events, line) => {
		const config = `${PACKAGE}${events}${everything}`;
		const { fix, issues } = await derive(config, task);
		expect(issues.map((i) => [i.rule, i.severity])).toEqual([['unnamed_tenant', 'error']]);
		const pasted = paste(config, fix!.text, 'grant');
		expect(pasted).toBe(applyAccessEdits(config, fix!.grant.map((a) => a.edit!)));
		expect(pasted).toContain(line);
		expect(pasted.match(/^events:/gm)).toHaveLength(1);
		expect(on(pasted)).toBe(true);
		for (const comment of comments(config)) expect(comments(pasted)).toContain(comment);
		expect((await derive(pasted, task)).issues).toEqual([]);
	});

	it.each(['grant', 'nobody'] as Way[])('beside an ungranted entity and no `system` role, by %s: one paste settles all three', async (way) => {
		const config = `${PACKAGE}events:\n  multi_tenant: false\naccess:\n  roles:\n    member:\n      about: Works.\n      grants:\n        - { entity: task, actions: [read, create, update, delete] }\n`;
		const entities = { ...task, invoice: ENTITY('invoice', 'tenant_scoped: true\n') };
		const { fix } = await derive(config, entities);
		expect(fix!.text).toContain('Grant them, declare the role, and turn events.multi_tenant on.');
		const after = await derive(paste(config, fix!.text, way), entities);
		expect(after.issues).toEqual([]);
	});

	it('an app with no `access:` block is told of both at once', async () => {
		const config = `${PACKAGE}events:\n  multi_tenant: false\n`;
		const { fix } = await derive(config, task);
		expect(fix!.grant.map((a) => a.under)).toEqual(['access', 'events']);
		expect(fix!.text).toContain('In codegen.config.yaml, line 5 becomes:\n\n  multi_tenant: true');
		expect((await derive(applyAccessEdits(config, fix!.grant.map((a) => a.edit!)), task)).issues).toEqual([]);
	});

	it('with its own copy of the table, it says what writes that again, for a harness to run too', async () => {
		const vendored = `runtime: vendored\nevents:\n  multi_tenant: false\n${everything}`;
		const installed = ['src/shared/subsystems/events/events.module.ts'];
		const { fix } = await derive(vendored, task, installed);
		expect(fix!.then).toEqual(['codegen subsystem install events --force']);
		expect(fix!.text).toContain('Turn it on, then run `codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id.');
		expect((await derive(paste(vendored, fix!.text, 'grant'), task, installed)).issues).toEqual([]);
	});

	it('an anchor’s copy is not edited: the message says the key and where', async () => {
		const config = `${PACKAGE}bridge: &b { multi_tenant: false }\nevents: *b\n${everything}`;
		expect(setInBlock(config, 'events', 'multi_tenant', 'true')).toBeNull();
		const { fix } = await derive(config, task);
		expect(fix!.text).toEndWith('In codegen.config.yaml, in events:\n\nmulti_tenant: true');
	});
});

describe('what codegen does not edit, or guess', () => {
	it('a parent written on one line: the message names the list and prints the lines, with no line number', async () => {
		const config = 'access: { roles: { member: { about: Works., grants: [{ entity: account, actions: [read] }] } } }\n';
		expect(addToAccessList(config, ['access', 'nobody'], [{ items: ['invoice.read'] }])).toBeNull();
		const { fix } = await derive(config, { ...NEW_ENTITIES, account: ENTITY('account') });
		expect(fix!.text).toContain('In codegen.config.yaml, in access.nobody:\n\n- account.create');
	});

	describe('two lists on one line: the second edit would undo the first, so its list is named', () => {
		const ALL = '[read, create, update, delete]';
		/** What a person does where a list is named and no line. */
		const inTheList = (text: string, additions: readonly AccessAddition[]) => {
			const config = yaml.parseDocument(text);
			for (const { under, items } of additions) for (const item of items) config.addIn(under.split('.'), config.createNode(yaml.parse(item)));
			return config.toString();
		};

		it.each([
			[
				'a role’s and `nobody`',
				`access: { default_role: member, roles: { member: { about: Works., grants: [{ entity: account, actions: ${ALL} }] } }, nobody: [account.archive] }\n`,
				{ connection: ENTITY('connection', 'generate: { writes: false }\n') },
				'access.nobody:\n\n- connection.read\n',
			],
			[
				'two roles’',
				`access:\n  default_role: guest\n  roles: { guest: { about: Looks., grants: [] }, clerk: { about: Files., grants: [{ entity: account, actions: ${ALL} }] }, boss: { about: Runs., grants: [{ entity: image, actions: ${ALL} }] } }\n  nobody: [account.archive]\n`,
				{
					asset: 'entity: { name: asset, plural: assets }\ndiscriminator: kind\nfields:\n  kind: { type: enum, choices: [image, upload], required: true }\n',
					image: 'entity: { name: image, plural: images }\ninherits: asset\nfields:\n  caption: { type: string, required: true }\n',
				},
				`access.roles.clerk.grants:\n\n- { entity: invoice, actions: ${ALL} }\n`,
			],
		] as [string, string, Record<string, string>, string][])('%s', async (_name, config, more, named) => {
			const entities = { account: ENTITY('account', 'permissions: [archive]\n'), invoice: ENTITY('invoice'), ...more };
			const installed = ['src/modules/connections/connections-auth.module.ts'];
			const before = await derive(config, entities, installed);
			const { fix } = before;
			expect(fix!.text.split('\nOr say')[0]!.match(/line \d+ becomes/g)).toHaveLength(1);
			expect(fix!.text).toContain(`In codegen.config.yaml, in ${named}`);
			const after = await derive(inTheList(paste(config, fix!.text, 'grant'), fix!.grant.filter((a) => a.edit === null)), entities, installed);
			expect(after.issues).toEqual([]);
			expect(difference(before, after)).toEqual(said(fix!.text, before));
		});
	});

	it('with no role granted anything, it says so instead of picking the least known one', async () => {
		const { fix } = await derive('access:\n  default_role: guest\n  roles:\n    guest: { about: Looks around. }\n', { invoice: ENTITY('invoice') });
		expect(fix!.grant).toEqual([{ under: 'the grants of a role', items: ['{ entity: invoice, actions: [read, create, update, delete] }'], roles: [], why: 'No role is granted anything yet, so no list says who these are for.', edit: null }]);
	});
});

describe('the message', () => {
	it('names what no role is granted, where the lines go, and every role that then has them', async () => {
		const { fix } = await derive(grants({ tail: `  nobody: [${NOBODY}] # on purpose\n` }), WITH_NOBODY);
		expect(fix!.text).toBe(`no role is granted these, so nobody could use them:

  contact.create, contact.update, contact.delete, contact.merge
  invoice.read, invoice.create, invoice.update, invoice.delete
  project.read, project.create, project.update, project.delete

Grant them.
In codegen.config.yaml, after line 9, in access.grant_sets.do_the_work.grants:

        - { entity: contact, actions: [create, update, delete, merge] }
        - { entity: invoice, actions: [read, create, update, delete] }
        - { entity: project, actions: [read, create, update, delete] }

The roles member and admin then have them.

Or say that no role has them.
In codegen.config.yaml, line 15 becomes:

  nobody: [project.archive, contact.create, contact.update, contact.delete, contact.merge, invoice.read, invoice.create, invoice.update, invoice.delete, project.read, project.create, project.update, project.delete] # on purpose`);
	});
});

describe('sync runs that do not say whose they are, in an app with tenants', () => {
	const task = { task: ENTITY('task', 'tenant_scoped: true\n') };

	it('one paste turns both options on, events too', async () => {
		const config = `runtime: package
subsystems:
  install: [events, integration]
events:
  multi_tenant: false
integration:
  backend: drizzle
  multi_tenant: false
access:
  roles:
    member: { about: Works., grants: [{ entity: task, actions: [read, create, update, delete] }] }
    system: { about: The app., grants: [] }
`;
		const { fix, issues } = await derive(config, task);
		expect(issues.map((i) => i.at).sort()).toEqual(['events.multi_tenant', 'integration.multi_tenant']);
		expect(fix!.grant.map((a) => a.under).sort()).toEqual(['events', 'integration']);
		const pasted = paste(config, fix!.text, 'grant');
		expect((yaml.parse(pasted) as { integration: { multi_tenant: boolean } }).integration.multi_tenant).toBe(true);
		expect((await derive(pasted, task)).issues).toEqual([]);
	});
});
