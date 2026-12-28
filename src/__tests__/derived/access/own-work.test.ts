/**
 * What the app's own work needs from the declarations (ACCESS-2b-1): a declared `system` role once something runs as it,
 * and events that say whose they are once an entity has a tenant.
 */

import { CONSUMER_SETUP_URL } from '../../../../runtime/errors';
import { describe, expect, it } from 'bun:test';

import { accessOf, entity, messages, oneRole, type Doc } from './_access';
import { OWN_WORK_SUBSYSTEMS, type OwnWorkInput, type OwnWorkSubsystem } from '../../../derived/access';

const own = (installed: OwnWorkSubsystem[], named = false, ownEventsTable = true): OwnWorkInput => ({
	installed: new Set(installed),
	namesItsTenant: { events: named, integration: named },
	ownEventsTable,
});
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
	] as Array<[OwnWorkSubsystem[], string]>)('%p installed: one problem, naming what runs as it', (installed, starts) => {
		const issues = issuesOf([task], oneRole(EVERYTHING), own(installed));
		expect(issues.map((i) => [i.rule, i.severity, i.at])).toEqual([['coverage', 'error', 'access.roles']]);
		expect(issues[0]!.message).toBe(
			`${starts} as the role 'system', which is not declared, so they hold no permission. Declare it, and grant it what they do.`,
		);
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
	const told = (names: string[], ownWork: OwnWorkInput) => messages(accessOf(names.map(scoped), { access: access(names), ownWork }), 'unnamed_tenant');

	it('stops generation, also in an app that declares no roles yet', () => {
		const ruleOf = (config: { access?: unknown }) => accessOf([scoped('task')], { ...config, ownWork: own(['events']) }).issues.map((i) => [i.rule, i.severity]);
		expect(ruleOf({ access: access(['task']) })).toEqual([['unnamed_tenant', 'error']]);
		expect(ruleOf({})).toContainEqual(['unnamed_tenant', 'error']);
	});

	it('names the entities, and what to do', () => {
		expect(told(['deal', 'task'], own(['events']))).toEqual([
			"events.multi_tenant: deal and task belong to a tenant, and this app's events don't say whose they are, so a handler or a triggered " +
				'job that reads one fails, and its event is not handled again. Turn it on, then run ' +
				'`codegen subsystem install events --force`; on the Drizzle backend, migrate too: domain_events gains tenant_id. ' +
				'From then on, an event published with nobody asking and no tenant named (a webhook, a script) is refused: ' +
				`"To the release where every permission is somebody's" in ${CONSUMER_SETUP_URL}`,
		]);
		// The packaged table has the column already.
		expect(told(['task'], own(['events'], false, false))[0]).toContain('its event is not handled again. Turn it on. From then on, ');
		expect(told(['task'], own(['events']))[0]).toStartWith('events.multi_tenant: task belongs to a tenant,');
		expect(told(['a', 'b', 'c', 'd', 'e'], own(['events']))[0]).toStartWith('events.multi_tenant: a, b, c, d and e belong');
		expect(told(['a', 'b', 'c', 'd', 'e', 'f'], own(['events']))[0]).toStartWith('events.multi_tenant: a, b, c, d and 2 more belong');
	});

	it('nothing to say: they do say it, events are not installed, or no entity has a tenant', () => {
		expect(told(['task'], own(['events'], true))).toEqual([]);
		expect(told(['task'], own(['jobs']))).toEqual([]);
		expect(issuesOf([task], access(['task']), own(['events']))).toEqual([]);
	});
});

describe('sync runs that do not say whose they are, in an app whose entities have a tenant', () => {
	const access = { roles: { member: { about: 'Works.', grants: [{ entity: 'task', actions: ['read', 'create', 'update', 'delete'] }] }, system: SYSTEM } };
	const told = (ownWork: OwnWorkInput) => messages(accessOf([scoped('task')], { access, ownWork }), 'unnamed_tenant');

	it('stops generation, in the words events have, and says what to do', () => {
		expect(told(own(['integration']))).toEqual([
			"integration.multi_tenant: task belongs to a tenant, and this app's sync runs don't say whose they are, so nothing makes a run keep " +
				"its log and its cursor to one tenant. Turn it on. A run then reads only its own tenant's cursor, so set tenant_id on the " +
				'integration_subscriptions rows you have.',
		]);
	});

	it('says nothing once it is on, without integration, or with no tenant to name', () => {
		expect(told(own(['integration'], true))).toEqual([]);
		expect(told(own([]))).toEqual([]);
		expect(messages(accessOf([task], { access, ownWork: own(['integration']) }), 'unnamed_tenant')).toEqual([]);
	});
});
