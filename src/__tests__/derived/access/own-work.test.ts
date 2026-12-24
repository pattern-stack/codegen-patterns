/**
 * What the app's own work needs from the declarations (ACCESS-2b-1): a declared `system` role once something runs as it,
 * and events that say whose they are once an entity has a tenant.
 */

import { describe, expect, it } from 'bun:test';

import { accessOf, entity, messages, oneRole, type Doc } from './_access';
import { OWN_WORK_SUBSYSTEMS, type OwnWorkInput, type OwnWorkSubsystem } from '../../../derived/access';

const own = (installed: OwnWorkSubsystem[], eventsNameTheirTenant = false): OwnWorkInput => ({ installed: new Set(installed), eventsNameTheirTenant });
const EVERYTHING = [{ entity: 'task', actions: ['read', 'create', 'update', 'delete'] }];
const SYSTEM = { about: "The app's own work.", grants: [] };
const task = entity('task');
const scoped = (name: string) => entity(name, { tenant_scoped: true });
const issuesOf = (entities: Doc[], access: unknown, ownWork: OwnWorkInput) =>
	accessOf(entities, { ...(access === undefined ? {} : { access }), ownWork }).issues;

describe("the app's own work runs as `system`, so the role has to be declared", () => {
	it.each([
		[['jobs'], 'jobs run'],
		[['events'], 'event handlers run'],
		[['integration'], 'integration runs run'],
		[['integration', 'jobs'], 'jobs and integration runs run'],
		[OWN_WORK_SUBSYSTEMS, 'jobs, event handlers and integration runs run'],
	] as Array<[OwnWorkSubsystem[], string]>)('%p installed: one warning, naming what runs as it', (installed, starts) => {
		const issues = issuesOf([task], oneRole(EVERYTHING), own(installed));
		expect(issues.map((i) => [i.rule, i.severity, i.at])).toEqual([['coverage', 'warning', 'access.roles']]);
		expect(issues[0]!.message).toBe(
			`${starts} as the role 'system', which is not declared, so they hold no permission. Add it under access.roles, and grant it what they do:\n` +
				'    system:\n      about: What jobs, integration runs and event handlers run as. No person has it.\n      grants: []',
		);
	});

	it('names the grant set init writes when the project has it', () => {
		const access = { grant_sets: { do_the_work: { about: 'All of it.', grants: EVERYTHING } }, ...oneRole(['do_the_work']) };
		const [issue] = issuesOf([task], access, own(['jobs']));
		expect(issue!.message).toContain('Add it under access.roles:\n');
		expect(issue!.message).toContain('grants: [do_the_work]');
	});

	it('nothing to say: the role is declared, whatever it holds; nothing runs by itself; or no role is declared at all', () => {
		const declared = { roles: { member: { about: 'Works.', grants: EVERYTHING }, system: SYSTEM } };
		expect(issuesOf([task], declared, own(OWN_WORK_SUBSYSTEMS))).toEqual([]);
		expect(issuesOf([task], oneRole(EVERYTHING), own([]))).toEqual([]);
		expect(issuesOf([task], undefined, own(OWN_WORK_SUBSYSTEMS)).map((i) => i.at)).toEqual(['access']);
	});
});

describe('events that do not say whose they are, in an app whose entities have a tenant', () => {
	const access = (names: string[]) => ({
		roles: { member: { about: 'Works.', grants: names.map((name) => ({ entity: name, actions: ['read', 'create', 'update', 'delete'] })) }, system: SYSTEM },
	});
	const told = (names: string[], ownWork: OwnWorkInput) => messages(accessOf(names.map(scoped), { access: access(names), ownWork }), 'coverage');

	it('is a warning that names the entities, and what to do', () => {
		expect(told(['deal', 'task'], own(['events']))).toEqual([
			"events.multi_tenant: deal and task belong to a tenant, and this app's events don't say whose they are, so a handler or a triggered " +
				'job that reads one fails, and its event is not handled again. Set `events: { multi_tenant: true }` and re-run ' +
				'`codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id.',
		]);
		expect(told(['task'], own(['events']))[0]).toStartWith('events.multi_tenant: task belongs to a tenant,');
		expect(told(['a', 'b', 'c', 'd', 'e'], own(['events']))[0]).toStartWith('events.multi_tenant: a, b, c, d and e belong');
		expect(told(['a', 'b', 'c', 'd', 'e', 'f'], own(['events']))[0]).toStartWith('events.multi_tenant: a, b, c, d and 2 more belong');
	});

	it('nothing to say: they do say it, events are not installed, or no entity has a tenant', () => {
		expect(told(['task'], own(['events'], true))).toEqual([]);
		expect(told(['task'], own(['jobs', 'integration']))).toEqual([]);
		expect(issuesOf([task], access(['task']), own(['events']))).toEqual([]);
	});
});
