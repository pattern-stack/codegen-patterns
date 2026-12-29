/**
 * What to write in `codegen.config.yaml` when no role is granted a permission, and the message that says so
 * (ACCESS-2c-1, `docs/specs/ACCESS-2c-1.md`). The edits come from `addToAccessList`, which the installs apply.
 */

import { parse } from 'yaml';

import { ACTION_NAMES } from '../../access/actions.js';
import {
	TENANT_NAMERS,
	TENANT_NAMING,
	tenantOptionAt,
	type TenantNaming,
	INSTALLED_ENTITIES,
	grantedByInstall,
	type InstalledEntities,
	ROLES_AT,
	SCAFFOLD_CONTEXT,
	SCAFFOLD_GRANT_SET,
	accessBlockYaml,
	grantLine,
	grantPlaceFor,
	permissionName,
	resolveAccessTable,
	systemRole,
	type AccessAddition,
	type AccessEdit,
	type AccessEntity,
	type AccessFix,
	type AccessIssue,
	type AccessTable,
	type EntityInstall,
	type Gains,
	type GrantPlace,
	type ProjectAccess,
} from '../../derived/access/index.js';
import { SYSTEM_ROLE } from '../../../runtime/access/names.js';
import { AccessConfigSchema, ContextsConfigSchema, type AccessConfig, type ContextsConfig } from '../../schema/codegen-config.schema.js';
import { addToAccessList, addToAccessMap, appendToConfig, applyAccessEdits, fromTheLastUp, setInBlock, writtenAt, type ItemGroup } from './access-edit.js';

export interface AccessFixInput {
	access: Pick<ProjectAccess, 'catalog' | 'table' | 'issues'>;
	/** The config's `access:` and `contexts:` blocks, parsed; undefined when it has none. */
	config: AccessConfig | undefined;
	contexts: ContextsConfig | undefined;
	/** The config file's text, and its name as the author knows it. */
	source: string;
	file: string;
	/** The installs that added entities to this project. */
	installs: readonly EntityInstall[];
	/** The project has its own copy of the events' table, to write again once `events.multi_tenant` is on. */
	ownEventsTable: boolean;
}

interface Missing {
	entity: AccessEntity;
	actions: string[];
}

/** What clears the coverage problems, and the events' tenant; null when there is nothing to change. */
export function accessFix(input: AccessFixInput): AccessFix | null {
	const own = OWN_WORK.flatMap(({ rule, at, fix }) => input.access.issues.filter((i) => i.rule === rule && i.at === at).map((i) => ({ ...fix(input), says: i.message })));
	const found = waysToFix(input, own.flatMap((o) => o.additions), own.flatMap((o) => o.then));
	if (found === null) return null;
	const ways = { ...found, grant: oncePerLine(found.grant), nobody: oncePerLine(found.nobody) };
	return { ...ways, text: messageOf(ways, own, input.access.table) };
}

/**
 * Each edit is made from the file as it is, so of two that replace one line the second would undo the first. The first
 * keeps its line. Another is printed as where codegen doesn't edit: its list, and the items.
 */
function oncePerLine(additions: readonly AccessAddition[]): AccessAddition[] {
	const replaced = new Set<number>();
	return additions.map((addition) => {
		const { line, replaces } = addition.edit ?? { line: 0, replaces: 0 };
		const lines = Array.from({ length: replaces }, (_, i) => line + i);
		if (lines.some((l) => replaced.has(l))) return { ...addition, edit: null };
		for (const l of lines) replaced.add(l);
		return addition;
	});
}

type Ways = Omit<AccessFix, 'text'>;

/** What one problem of the app's own work (`own-work.ts`) takes: one more edit of either way, and what to run after it. */
interface OwnWorkFix {
	additions: AccessAddition[];
	then: string[];
	/** As the headings say it: `Grant them, and declare the role.` */
	and: string;
}

/**
 * Each problem of the app's own work, by its rule and where it is. A sync that may not save custom fields (`synced_fields`) is
 * at `access.roles` too and has no row: it is a warning, and what it needs is a grant, which its own words name.
 */
const OWN_WORK: readonly { rule: AccessIssue['rule']; at: string; fix(input: AccessFixInput): OwnWorkFix }[] = [
	{ rule: 'coverage', at: ROLES_AT, fix: ({ source, config }) => ({ additions: config === undefined ? [] : [systemRoleAddition(source, config)], then: [], and: 'declare the role' }) },
	...TENANT_NAMING.map((name) => ({
		rule: 'unnamed_tenant' as const,
		at: tenantOptionAt(name),
		fix: ({ source, ownEventsTable }: AccessFixInput): OwnWorkFix => ({
			additions: [tenantAddition(source, name)],
			then: TENANT_NAMERS[name].then({ ownEventsTable }),
			and: `turn ${tenantOptionAt(name)} on`,
		}),
	})),
];

function waysToFix(input: AccessFixInput, both: AccessAddition[], then: string[]): Ways | null {
	const { catalog, table } = input.access;
	const { source, config, file } = input;
	const ungranted = table.coverage.filter((c) => c.state === 'ungranted').map((c) => c.permission);
	if (ungranted.length === 0) return both.length === 0 ? null : { file, ungranted, grant: both, nobody: [], then };
	const isMissing = new Set(ungranted);
	const missing: Missing[] = catalog.entities
		.map((entity) => ({ entity, actions: entity.actions.filter((a) => isMissing.has(permissionName(entity.name, a))) }))
		.filter((m) => m.actions.length > 0);

	const broughtBy = (name: string) => input.installs.find((i) => (INSTALLED_ENTITIES[i].entities as readonly string[]).includes(name));
	const own = missing.filter((m) => broughtBy(m.entity.name) === undefined);
	// What an install's own operation asks for is there to be granted, like the app's own: only the rest it brought is nobody's.
	const askedFor = new Set(input.installs.flatMap((i) => grantedByInstall((INSTALLED_ENTITIES[i] as InstalledEntities).grant)));
	const asked = missing
		.filter((m) => broughtBy(m.entity.name) !== undefined)
		.map(({ entity, actions }) => ({ entity, actions: actions.filter((a) => askedFor.has(permissionName(entity.name, a))) }))
		.filter((m) => m.actions.length > 0);
	const permissionsOf = (all: readonly Missing[]) => all.flatMap((m) => m.actions.map((a) => permissionName(m.entity.name, a)));
	// What an install's own operation asks for has a note of its own: the install's says its operations don't need the rest.
	const brought = input.installs
		.flatMap((install) => {
			const { note, grant } = INSTALLED_ENTITIES[install] as InstalledEntities;
			const all = permissionsOf(missing.filter((m) => broughtBy(m.entity.name) === install));
			return [
				{ install, note, items: all.filter((p) => !askedFor.has(p)) },
				{ install, note: grant?.note ?? [], items: all.filter((p) => askedFor.has(p)) },
			];
		})
		.filter((g) => g.items.length > 0);

	if (config === undefined) return { file, ungranted, grant: [wholeBlock(input, own, brought), ...both], nobody: [], then };
	const nobody = (groups: ItemGroup[]): AccessAddition[] =>
		groups.length === 0
			? []
			: [{ under: 'access.nobody', items: groups.flatMap((g) => g.items), roles: [], edit: addToAccessList(source, ['access', 'nobody'], groups) }];
	const lines = withoutCoveredKinds([...own, ...asked]);
	// A name that resolves to nothing changes who has what: who is least known, and what is missing, isn't known until it is right.
	const wrong = input.access.issues.filter((i) => i.rule === 'reference' && i.at.startsWith('access.')).map((i) => i.at);
	const first = lines.length > 0 ? [...new Set(wrong)] : [];
	const granted = first.length > 0 ? withoutPlace(input, lines, isMissing) : grants(input, config, lines, isMissing, both.filter((a) => a.under === ROLES_AT));
	return {
		file,
		...(first.length > 0 ? { first } : {}),
		ungranted,
		grant: [...granted, ...nobody(brought.filter((g) => !g.items.some((p) => askedFor.has(p)))), ...both],
		nobody: [...nobody([...(own.length > 0 ? [{ items: permissionsOf(own) }] : []), ...brought]), ...both],
		then,
	};
}

/**
 * The grant set `system` is given when it is added: the scaffold's, when a role has it. One that no role has would give
 * `system` what the other way says nobody has.
 */
const systemSet = (config: AccessConfig) => (Object.values(config.roles).some((role) => role.grants.includes(SCAFFOLD_GRANT_SET)) ? SCAFFOLD_GRANT_SET : null);

/** The `system` role, for a project whose jobs, handlers or runs need one (`own-work.ts`). */
function systemRoleAddition(source: string, config: AccessConfig): AccessAddition {
	const role = { ...systemRole(systemSet(config)) };
	return {
		under: ROLES_AT,
		items: [`${SYSTEM_ROLE}: { about: "${role.about}", grants: ${role.grants} }`],
		keys: true,
		roles: [],
		edit: addToAccessMap(source, ['access', 'roles', SYSTEM_ROLE], role),
	};
}

/** The option that has a subsystem say whose its work is, in the block that is there. */
function tenantAddition(source: string, name: TenantNaming): AccessAddition {
	return { under: name, items: ['multi_tenant: true'], keys: true, roles: [], edit: setInBlock(source, name, 'multi_tenant', 'true') };
}

/** A kind's action that the base's own line covers needs no line of its own. */
function withoutCoveredKinds(all: readonly Missing[]): Missing[] {
	const byName = new Map(all.map((m) => [m.entity.name, m]));
	return all
		.map(({ entity, actions }) => {
			const base = entity.base === undefined ? undefined : byName.get(entity.base);
			const covered = base?.entity.grantChildrenAutomatically ? base.actions : [];
			return { entity, actions: actions.filter((a) => !covered.includes(a)) };
		})
		.filter((m) => m.actions.length > 0);
}

/**
 * One addition for each list the lines go in. Who gets what is read from the table, derived again with the lines in it:
 * `beside` is what goes in with them (the `system` role), so its own gains are not theirs.
 */
function grants(input: AccessFixInput, config: AccessConfig, own: readonly Missing[], missing: ReadonlySet<string>, beside: readonly AccessAddition[]): AccessAddition[] {
	const lines = (path: string[], items: string[]): AccessAddition => ({ under: path.join('.'), items, roles: [], edit: addToAccessList(input.source, path, [{ items }]) });
	const has = new Set(tableWith(input, beside).ticks.map(tickKey));
	const gains = (addition: AccessAddition): Gains => tableWith(input, [...beside, addition]).ticks.filter((t) => !has.has(tickKey(t)));

	const byList = new Map<string, { place: GrantPlace; own: Missing[] }>();
	for (const m of own) {
		const place = asWritten(input.source, grantPlaceFor(config, m.entity, m.actions, missing, (at) => gains(lines(at, itemsOf([m])))));
		const under = place.path?.join('.') ?? NO_PLACE;
		byList.set(under, { place, own: [...(byList.get(under)?.own ?? []), m] });
	}
	return [...byList.values()].flatMap(({ place, own: here }) => {
		if (place.path === null) return withoutPlace(input, here, missing, whyNoPlace(place.between));
		const addition = lines(place.path, itemsOf(here));
		const gained = gains(addition);
		const { covers } = reachOf(input, here, missing);
		const also = byReason(gained.filter((t) => !missing.has(t.permission)), (t) => ({ role: t.role }));
		return { ...addition, roles: [...new Set(gained.map((t) => t.role))], ...some({ covers, also }) };
	});
}

/** The place by the list that is written out: an alias has no line to add to. */
function asWritten(source: string, place: GrantPlace): GrantPlace {
	if (place.path !== null) return { path: writtenAt(source, place.path) };
	const between = place.between.map(({ path, roles }) => ({ path: writtenAt(source, path), roles }));
	return { path: null, between: [...new Map(between.map((l) => [l.path.join('.'), l])).values()] };
}

const itemsOf = (own: readonly Missing[]) => own.map(({ entity, actions }) => grantLine({ entity: entity.name }, actions));

/** The lines without a place: a person chooses the list, so what they bring is said of whoever gets them. */
function withoutPlace(input: AccessFixInput, own: readonly Missing[], missing: ReadonlySet<string>, why?: string): AccessAddition[] {
	if (own.length === 0) return [];
	return [{ under: NO_PLACE, items: itemsOf(own), roles: [], ...some(reachOf(input, own, missing)), ...(why === undefined ? {} : { why }), edit: null }];
}

/** Why no list is chosen, with each list's roles: the lines give to all of them. */
function whyNoPlace(between: readonly { path: string[]; roles: string[] }[]): string {
	if (between.length === 0) return 'No role is granted anything yet, so no list says who these are for.';
	return [
		"No default_role is named, so codegen can't tell which of these lists they are for:",
		...between.map(({ path, roles }) => `  ${path.join('.')}: ${and(roles)} ${roles.length === 1 ? 'has' : 'have'} it`),
	].join('\n');
}

/** What these lines bring that none of them names, wherever they go: the table of one role that has them and nothing else. */
function reachOf({ access }: AccessFixInput, own: readonly Missing[], missing: ReadonlySet<string>): Required<Pick<AccessAddition, 'covers' | 'also'>> {
	const one = AccessConfigSchema.parse({ roles: { somebody: { about: 'Whoever gets the lines.', grants: own.map(({ entity, actions }) => ({ entity: entity.name, actions })) } } });
	const named = new Set(own.flatMap(({ entity, actions }) => actions.map((a) => permissionName(entity.name, a))));
	const brought = resolveAccessTable({ catalog: access.catalog, access: one }).table.ticks.filter((t) => !named.has(t.permission));
	return {
		covers: byReason(brought.filter((t) => missing.has(t.permission)), () => ({})),
		also: byReason(brought.filter((t) => !missing.has(t.permission)), () => ({})),
	};
}

/** The lists that say something. */
const some = (lists: Pick<AccessAddition, 'covers' | 'also'>) => ({
	...(lists.covers?.length ? { covers: lists.covers } : {}),
	...(lists.also?.length ? { also: lists.also } : {}),
});

const tickKey = (t: { role: string; permission: string }) => `${t.role}\n${t.permission}`;

/** The table of the config with these additions in it, as it is once they are pasted. */
function tableWith({ source, access }: AccessFixInput, additions: readonly AccessAddition[]): AccessTable {
	const config = parse(applyAccessEdits(source, additions.flatMap((a) => a.edit ?? []))) as Record<string, unknown>;
	// Where codegen doesn't edit the text, a person puts the lines in the same place.
	for (const { under, items, keys } of additions.filter((a) => a.edit === null)) {
		const at = under.split('.').reduce((from, key) => (from as Record<string, unknown>)[key], config as unknown);
		if (keys) Object.assign(at as object, ...items.map((item) => parse(item) as object));
		else (at as unknown[]).push(...items.map((item) => parse(item) as unknown));
	}
	return resolveAccessTable({
		catalog: access.catalog,
		access: AccessConfigSchema.parse(config.access),
		contexts: ContextsConfigSchema.optional().parse(config.contexts ?? undefined),
	}).table;
}

/** Permissions together by what gives them (only a base's line reaches further than it says), and by `whose` they are. */
function byReason(ticks: Gains, whose: (tick: Gains[number]) => { role?: string }): NonNullable<AccessAddition['also']> {
	const by = new Map<string, NonNullable<AccessAddition['also']>[number]>();
	for (const tick of ticks) {
		const { steps, label } = tick.via[0]!;
		const base = steps.find((s) => s.kind === 'base')?.name;
		const because = base === undefined ? label : `${base} passes its grants on`;
		const who = whose(tick);
		const key = `${who.role}\n${because}`;
		const at = by.get(key) ?? { ...who, permissions: [], because };
		at.permissions.push(tick.permission);
		by.set(key, at);
	}
	return [...by.values()];
}

/** Nothing says which role this is for: `why`, or `AccessFix.first`. */
const NO_PLACE = 'the grants of a role';

/** What an install brought, with the install's name. */
type Brought = ItemGroup & { readonly install: EntityInstall };

/** `access:` for an app that has none. What it grants is what a signed-in person could do before, but for what an install brought. */
function wholeBlock({ source, contexts }: AccessFixInput, own: readonly Missing[], brought: readonly Brought[]): AccessAddition {
	const items = own.map((m) => grantLine({ entity: m.entity.name }, m.actions));
	// What an install's own operation asks for is granted here as the install would have; the rest it brought is nobody's.
	const installs = [...new Set(brought.map((g) => g.install))];
	const installGrants = installs.flatMap((install) => {
		const grant = (INSTALLED_ENTITIES[install] as InstalledEntities).grant;
		return grant ? [grant] : [];
	});
	const toRoles = installGrants.flatMap((grant) => grantedByInstall(grant));
	const ofInstalls = installGrants.map((grant) => grantLine({ entity: grant.entity }, grant.actions));
	// An app with nothing but what an install brought has no entity to name yet: the scaffold's context, as `project init`
	// has it. One that says `contexts:` itself keeps its own, and grants nothing until it has an entity.
	const scaffold = items.length === 0 && contexts === undefined;
	const block = accessBlockYaml({
		about: 'Read and change everything.',
		grants: [...(scaffold ? [grantLine({ context: SCAFFOLD_CONTEXT }, ACTION_NAMES)] : items), ...ofInstalls],
		nobody: brought.map((g) => ({ note: g.note ?? [], permissions: g.items.filter((p) => !toRoles.includes(p)) })),
	});
	const context = scaffold ? `\n\ncontexts:\n  ${SCAFFOLD_CONTEXT}:\n    grant_children_automatically: true` : '';
	return { under: 'access', items: [...items, ...ofInstalls], roles: ['member', 'admin', 'owner', SYSTEM_ROLE], but: installs, edit: appendToConfig(source, block + context) };
}

/** What the message reads of the table as it is. */
type Told = Pick<AccessTable, 'defaultRole' | 'nobody'>;

// ── What it says ─────────────────────────────────────────────────────────────

const and = (names: readonly string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function whereItGoes(file: string, addition: AccessAddition, edit: AccessEdit): string {
	if (edit.replaces === 0) return `In ${file}, after line ${edit.line - 1}, in ${addition.under}:`;
	const last = edit.line + edit.replaces - 1;
	return edit.replaces === 1 ? `In ${file}, line ${edit.line} becomes:` : `In ${file}, lines ${edit.line} to ${last} become:`;
}

/** One way, its additions in the order they are pasted (`fromTheLastUp`); one with no edit, which names a place and no line, last. */
function wayLines(file: string, additions: readonly AccessAddition[], table: Told): string[] {
	const placed = [...additions].sort((a, b) => (a.edit && b.edit ? fromTheLastUp(a.edit, b.edit) : Number(a.edit === null) - Number(b.edit === null)));
	return placed.flatMap((addition) => [
		...(addition.why === undefined ? [] : [addition.why]),
		addition.edit ? whereItGoes(file, addition, addition.edit) : `In ${file}, in ${addition.under}:`,
		'',
		...(addition.edit?.lines ?? addition.items.map((item) => (addition.keys ? item : `- ${item}`))),
		'',
		...whoHasThem(addition, table),
	]);
}

/** Who has the lines once they are pasted, what else comes with them, and what generation says of that next. */
function whoHasThem({ roles, covers = [], also = [] }: AccessAddition, { defaultRole, nobody }: Told): string[] {
	const everybody = defaultRole !== undefined && roles.includes(defaultRole) ? ` ${defaultRole} is the default role, so everybody who signs in does.` : '';
	const kept = nobody.filter((p) => also.some((a) => a.permissions.includes(p)));
	const lines = [
		...covers.map((c) => `They cover ${c.permissions.join(', ')} too: ${c.because}.`),
		...(roles.length > 0 ? [`${roles.length === 1 ? 'The role' : 'The roles'} ${and(roles)} then ${roles.length === 1 ? 'has' : 'have'} them.${everybody}`] : []),
		...also.map((a) => `${a.role ?? 'Whoever gets them'} then also has ${a.permissions.join(', ')}: ${a.because}.`),
		...(kept.length > 0
			? [`access.nobody lists ${kept.join(', ')}, so generation stops there next, unless you take ${kept.length === 1 ? 'it' : 'them'} out of that list too.`]
			: []),
		...(also.length > 0 ? ['To keep a base and its kinds apart, write `access: { grant_children_automatically: false }` on the base first, and run this again.'] : []),
	];
	return lines.length === 0 ? [] : [...lines, ''];
}

/** The permissions, a line for each entity. */
function ungrantedLines(ungranted: readonly string[]): string[] {
	const byEntity = new Map<string, string[]>();
	for (const p of ungranted) {
		const entity = p.slice(0, p.indexOf('.'));
		byEntity.set(entity, [...(byEntity.get(entity) ?? []), p]);
	}
	return [...byEntity.values()].map((ps) => `  ${ps.join(', ')}`);
}

/** The message: what is missing, and the ways to say who may. `own`: what is said of each problem of the app's own work. */
function messageOf(fix: Ways, own: readonly { says: string; and: string }[], table: Told): string {
	const says = own.flatMap(({ says: text }) => [text, '']);
	const block = fix.grant.find((a) => a.under === 'access');
	const lines =
		block?.edit != null
			? [...blockLines(fix.file, block, block.edit), ...(fix.grant.length > 1 ? ['', ...says, ...wayLines(fix.file, fix.grant.filter((a) => a !== block), table)] : [])]
			: fix.ungranted.length === 0
				? [...says, ...wayLines(fix.file, fix.grant, table)]
				: [
						...(fix.first ? [`Correct ${and(fix.first)} first, and run this again. Until then codegen can't tell who is granted what, so it doesn't say which list the lines go in.`, ''] : []),
						...says,
						'no role is granted these, so nobody could use them:',
						'',
						...ungrantedLines(fix.ungranted),
						'',
						`Grant them${alsoDo(own)}.`,
						...wayLines(fix.file, fix.grant, table),
						`Or say that no role has them${alsoDo(own)}.`,
						...wayLines(fix.file, fix.nobody, table),
					];
	return lines.join('\n').trimEnd();
}

/** `, declare the role, and turn events.multi_tenant on`: what a way does beside its own lines. */
function alsoDo(own: readonly { and: string }[]): string {
	return own.map(({ and: what }, i) => (i === own.length - 1 ? `, and ${what}` : `, ${what}`)).join('');
}

/** The whole `access:` block, for an app that has none. */
function blockLines(file: string, block: AccessAddition, edit: AccessEdit): string[] {
	const but = block.but?.length ? `, but for what ${and(block.but)} brought (under nobody, at the end)` : '';
	return [
		'this app says nowhere who can do what, and its services are about to ask.',
		'',
		`Paste this at the end of ${file}. It lets everybody who is signed in do what they could do before, which is`,
		`everything${but}. Then take away what they shouldn't have.`,
		...edit.lines,
	];
}
