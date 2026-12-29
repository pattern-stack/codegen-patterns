/**
 * The access printers (ADR-049 §4, ACCESS-1): `<generated>/permissions.ts`, `<generated>/ACCESS.md` and the table
 * `codegen project access` prints. Each prints the one derivation (`src/derived/access/`); none resolves a grant or
 * builds a permission name.
 */

import path from 'node:path';

import type { AccessLink, AccessTenant, Permission, PermissionCatalog, ProjectAccess, Tick } from '../../derived/access/types.js';
import { CODEGEN_BANNER, writeGeneratedFile } from '../../utils/generated-file.js';

export const PERMISSIONS_FILE = 'permissions.ts';
export const ACCESS_DOC_FILE = 'ACCESS.md';

/** `ROLE_GRANTS`' check: every role, each over permissions the catalog has. */
const ROLE_GRANTS_TYPE =
	'globalThis.Readonly<\n\tglobalThis.Record<Role, globalThis.Readonly<globalThis.Partial<globalThis.Record<Permission, readonly string[]>>>>\n>';

/** Which entity is the tenant (TEN-2): its rows are out of reach of every role but their own tenant's. */
const tenantLine = ({ entity, because }: AccessTenant): string =>
	entity === null
		? `The tenant is outside the app: ${because}.`
		: `The tenant is \`${entity}\` (\`${because}\` points at it): whatever their role, a requester reads and changes only the one that is their tenant.`;

const literal = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function constArray(name: string, values: readonly string[]): string {
	if (values.length === 0) return `export const ${name} = [] as const;`;
	return `export const ${name} = [\n${values.map((v) => `\t${literal(v)},`).join('\n')}\n] as const;`;
}

/**
 * `<generated>/permissions.ts`: the catalog as a `const` array and its union, so an unknown permission is a compile
 * error, and the resolved table as data (`ROLE_GRANTS`: role → permission → the row levels held), which the app's
 * `config` role source reads (`runtime/access/`, ACCESS-2a). Emitted names follow the `globalThis.<Name>` rule (#813).
 */
export function renderPermissionsModule(access: ProjectAccess): string {
	const { catalog, table } = access;
	const grants = table.roles
		.map((role) => {
			const held = table.ticks.filter((t) => t.role === role.name);
			if (held.length === 0) return `\t${role.name}: {},`;
			return `\t${role.name}: {\n${held.map((t) => `\t\t${literal(t.permission)}: [${t.levels.map(literal).join(', ')}],`).join('\n')}\n\t},`;
		})
		.join('\n');
	return [
		CODEGEN_BANNER,
		'',
		'/**',
		' * Every permission this app has (ADR-049): `<entity>.<action>`, derived from the entity YAML. A service names a',
		' * permission, never a role. `codegen project access` prints who is granted each, and why.',
		' */',
		constArray('PERMISSIONS', catalog.permissions.map((p) => p.name)),
		'',
		'export type Permission = (typeof PERMISSIONS)[number];',
		'',
		'/** The roles `access.roles` declares in codegen.config.yaml, in the order written. */',
		constArray('ROLES', table.roles.map((r) => r.name)),
		'',
		'export type Role = (typeof ROLES)[number];',
		'',
		'/** `access.default_role`: the role of an actor whose way in names none. `null`: such an actor holds nothing. */',
		`export const DEFAULT_ROLE: Role | null = ${table.defaultRole !== undefined ? literal(table.defaultRole) : 'null'};`,
		'',
		'/**',
		' * What each role is granted, with `includes:`, grant sets, contexts and bases resolved: each permission with the',
		' * rows it covers (`tenant`: every row of the tenant). The running app resolves a requester\'s roles from it.',
		' */',
		`export const ROLE_GRANTS = {${grants ? `\n${grants}\n` : ''}} as const satisfies ${ROLE_GRANTS_TYPE};`,
		'',
	].join('\n');
}

// ============================================================================
// The table, as text
// ============================================================================

const GRANTED = 'yes';

/** A permission's origin, in words. */
function originLabel(p: Permission): string {
	if (p.origin.from === 'action') return `built-in action \`${p.origin.action}\``;
	return `declared by ${p.origin.at.doc.name} (\`${p.origin.at.path[0]}:\`)`;
}

/** A role's ticks grouped by the chain that granted them, in the order the chains first appear. */
export function ticksByChain(ticks: readonly Tick[], role: string): { chain: string; permissions: string[] }[] {
	const groups = new Map<string, string[]>();
	for (const tick of ticks) {
		if (tick.role !== role) continue;
		for (const chain of tick.via) groups.set(chain.label, [...(groups.get(chain.label) ?? []), tick.permission]);
	}
	return [...groups].map(([chain, permissions]) => ({ chain, permissions }));
}

function roleLabel(role: { name: string; default: boolean }): string {
	return role.default ? `${role.name} (default)` : role.name;
}

/** The ungated methods, grouped by why (the derivation's `reason`), each group's methods by entity. */
export function ungatedGroups(catalog: PermissionCatalog): { reason: string; entities: { entity: string; methods: string[] }[] }[] {
	const byReason = new Map<string, Map<string, string[]>>();
	for (const u of catalog.ungated) {
		const entities = byReason.get(u.reason) ?? new Map<string, string[]>();
		entities.set(u.entity, [...(entities.get(u.entity) ?? []), u.name]);
		byReason.set(u.reason, entities);
	}
	return [...byReason].map(([reason, entities]) => ({
		reason,
		entities: [...entities].map(([entity, methods]) => ({ entity, methods })),
	}));
}

/** Each base operation that also checks a kind's permission on a row of that kind, in requirement order. */
function kindRowChecks(catalog: PermissionCatalog): { operation: string; checks: string[] }[] {
	return catalog.requirements.flatMap((r) => {
		const checks = r.requires.flatMap((q) => (q.onRowKind ? [q.onRowKind.label] : []));
		return checks.length > 0 ? [{ operation: `${r.entity}.${r.name}`, checks }] : [];
	});
}
const KIND_CHECKS = 'Checked on the row\'s kind (holding the base\'s permission doesn\'t mean holding the kind\'s)';

/** What needs more than the permission named after it: an entity's operations on every call, and those another service asks about too. */
function askedTogether(catalog: PermissionCatalog): { operation: string; needs: string }[] {
	const entities = catalog.entities.flatMap((e) =>
		Object.entries(e.asks ?? {}).flatMap(([action, all]) => (all!.length > 1 ? [{ operation: `${e.name}: ${action}`, needs: all!.join(' and ') }] : [])),
	);
	const others = catalog.requirements.flatMap((r) => {
		const by = r.requires.filter((q) => q.askedBy !== undefined);
		if (by.length === 0) return [];
		const own = r.requires.filter((q) => q.askedBy === undefined && q.onRowKind === undefined).map((q) => q.permission);
		const when = by[0]!.askedBy!.when;
		return [{ operation: `${r.entity}.${r.name}`, needs: `${own.join(' and ')}, and ${by.map((q) => q.permission).join(' and ')}${when ? ` when ${when}` : ''}` }];
	});
	const copies = catalog.requirements.flatMap((r) => {
		const copied = r.requires.filter((q) => q.copies !== undefined);
		if (copied.length === 0) return [];
		const own = r.requires.filter((q) => q.copies === undefined).map((q) => q.permission);
		return [{ operation: `${r.entity}.${r.name}`, needs: `${own.join(' and ')}, and ${copied.map((q) => `${q.permission} for the ${q.copies} rows it copies`).join(' and ')}` }];
	});
	return [...entities, ...others, ...copies];
}
const TOGETHER = 'Asks for more than one';

/** The heading of the links, and what one's row says it asks for. */
const LINKS = "Links (no permission of their own: each asks for one of its ends')";
const together = (way: readonly string[]) => way.join(' and ');
const oneOf = (ways: readonly (readonly string[])[]) => ways.map(together).join(' or ');
const linkLine = (l: AccessLink) => `${l.name}: read by ${oneOf(l.read)}; changed by ${oneOf(l.write)}`;

/** The heading of what a read shows of other entities. */
const ALSO_SHOWN = 'What a read also shows (the check is on the entity asked for)';
/** The heading of who sees a row by writing it. */
const BY_WRITING = 'Who sees a row by writing it (the operation answers with the whole row)';
/** The heading of the live feeds. */
const FEEDS = 'Live feeds and what opens each (for every row of the workspace: a grant for some of them opens none)';
/** The heading of what can be called and has no permission. */
const OUTSIDE = 'Has no permission, and what decides instead';
const beyondLine = (b: { role: string; entities: string[] }) => `${b.role} can't read ${b.entities.join(', ')}, and sees it here`;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The lines `codegen project access` prints: roles, the matrix, where each tick came from, what is left over. */
export function formatAccessTable(access: ProjectAccess): string[] {
	const { catalog, table } = access;
	const lines: string[] = [];
	const roles = table.roles;

	if (roles.length > 0) {
		lines.push('Roles');
		const width = Math.max(...roles.map((r) => roleLabel(r).length));
		for (const r of roles) {
			const includes = r.includes.length > 0 ? ` (includes ${r.includes.join(', ')})` : '';
			lines.push(`  ${roleLabel(r).padEnd(width)}  ${r.about}${includes}`);
		}
		lines.push('');
	}

	lines.push(`Who can do what (${plural(roles.length, 'role')}, ${plural(catalog.permissions.length, 'permission')})`);
	const nameWidth = Math.max('permission'.length, ...catalog.permissions.map((p) => p.name.length));
	const colWidths = roles.map((r) => Math.max(r.name.length, GRANTED.length));
	const granted = new Set(table.ticks.map((t) => `${t.role}\n${t.permission}`));
	const nobody = new Set(table.nobody);
	lines.push(`  ${'permission'.padEnd(nameWidth)}  ${roles.map((r, i) => r.name.padEnd(colWidths[i]!)).join('  ')}`.trimEnd());
	for (const p of catalog.permissions) {
		const cells = roles.map((r, i) => (granted.has(`${r.name}\n${p.name}`) ? GRANTED : '').padEnd(colWidths[i]!)).join('  ');
		lines.push(`  ${p.name.padEnd(nameWidth)}  ${cells}${nobody.has(p.name) ? '  nobody' : ''}`.trimEnd());
	}

	if (table.ticks.length > 0) {
		lines.push('', 'Where each grant comes from');
		for (const r of roles) {
			for (const group of ticksByChain(table.ticks, r.name)) {
				lines.push(`  ${group.chain}`);
				lines.push(`    ${group.permissions.join(', ')}`);
			}
		}
	}

	const kindChecks = kindRowChecks(catalog);
	if (kindChecks.length > 0) {
		lines.push('', KIND_CHECKS);
		for (const k of kindChecks) lines.push(`  ${k.operation}`, ...k.checks.map((c) => `    ${c}`));
	}

	const more = askedTogether(catalog);
	if (more.length > 0) lines.push('', TOGETHER, ...more.map((m) => `  ${m.operation} needs ${m.needs}`));
	const notes = catalog.permissions.filter((p) => p.note !== undefined);
	if (notes.length > 0) lines.push('', 'Beside a permission', ...notes.map((p) => `  ${p.name}: ${p.note}`));

	if (access.links.length > 0) lines.push('', LINKS, ...access.links.map((l) => `  ${linkLine(l)}`));

	if (access.alsoShown.length > 0) {
		lines.push('', ALSO_SHOWN);
		for (const s of access.alsoShown) {
			lines.push(`  ${s.permission}`);
			for (const e of s.shows) lines.push(`    ${e.entity}: ${e.ways.join('; ')}`);
			for (const b of s.beyond) lines.push(`    ${beyondLine(b)}`);
		}
	}
	if (access.shownByWriting.length > 0) lines.push('', BY_WRITING, ...access.shownByWriting.map((w) => `  ${w.entity}: ${w.label}`));
	if (access.feeds.length > 0) lines.push('', FEEDS, ...access.feeds.map((f) => `  ${f.id}: ${oneOf(f.read)}`));

	if (access.outside.length > 0) lines.push('', OUTSIDE, ...access.outside.map((o) => `  ${o.operations.join(', ')}: ${o.decides}`));

	if (catalog.ungated.length > 0) {
		lines.push('', `Not gated by codegen (${plural(catalog.ungated.length, 'service method')})`);
		for (const group of ungatedGroups(catalog)) {
			lines.push(`  ${group.reason}:`);
			for (const e of group.entities) lines.push(`    ${e.entity}: ${e.methods.join(', ')}`);
		}
	}
	lines.push('', tenantLine(access.tenant), ...access.notices);
	return lines;
}

// ============================================================================
// ACCESS.md
// ============================================================================

const mdRow = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
const mdTable = (head: readonly string[], rows: readonly (readonly string[])[]) => [
	mdRow(head),
	mdRow(head.map(() => '---')),
	...rows.map(mdRow),
];
const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** `<generated>/ACCESS.md`: the same table, for a reader and for the diff when a role changes. */
export function renderAccessMarkdown(access: ProjectAccess): string {
	const { catalog, table } = access;
	const roles = table.roles;
	const granted = new Set(table.ticks.map((t) => `${t.role}\n${t.permission}`));
	const nobody = new Set(table.nobody);
	const out: string[] = [
		'<!-- AUTO-GENERATED by @pattern-stack/codegen. Do not edit. Run `codegen entity new --all` to refresh. -->',
		'',
		'# Access',
		'',
		'Who can do what in this app. Derived from the entity YAML (the permissions) and the `access:` and `contexts:`',
		'blocks of `codegen.config.yaml` (the roles and their grants). `codegen project access` prints the same table.',
		'',
	];
	out.push(...access.notices.flatMap((l) => [l, '']), tenantLine(access.tenant), '');

	if (roles.length > 0) {
		out.push('## Roles', '');
		out.push(...mdTable(['Role', 'About', 'Includes'], roles.map((r) => [roleLabel(r), mdCell(r.about), r.includes.join(', ')])), '');
		if (table.defaultRole === undefined) {
			out.push('There is no `default_role`: an actor whose way in names no role holds nothing.', '');
		}
		if (table.grantSets.length > 0) {
			out.push('## Grant sets', '');
			out.push(...mdTable(['Grant set', 'About'], table.grantSets.map((s) => [s.name, mdCell(s.about)])), '');
		}
	}

	out.push('## Who can do what', '');
	if (catalog.permissions.length === 0) {
		out.push('No permissions yet: no entity has been generated.', '');
	} else {
		out.push(
			...mdTable(
				['Permission', ...roles.map((r) => r.name), ...(nobody.size > 0 ? ['Nobody'] : [])],
				catalog.permissions.map((p) => [
					p.name,
					...roles.map((r) => (granted.has(`${r.name}\n${p.name}`) ? GRANTED : '')),
					...(nobody.size > 0 ? [nobody.has(p.name) ? GRANTED : ''] : []),
				]),
			),
			'',
		);
	}

	if (table.ticks.length > 0) {
		out.push('## Where each grant comes from', '');
		for (const r of roles) {
			const groups = ticksByChain(table.ticks, r.name);
			if (groups.length === 0) continue;
			out.push(`### ${r.name}`, '');
			for (const g of groups) out.push(`- \`${g.chain}\`: ${g.permissions.join(', ')}`);
			out.push('');
		}
	}

	if (access.alsoShown.length > 0) {
		out.push('## What a read also shows', '');
		out.push("The check is on the entity that is asked for. These come with it, through its own relationships and `api.includes`.", '');
		out.push(
			...mdTable(
				['Permission', 'Also shows', 'How', 'Roles that can\'t read it otherwise'],
				access.alsoShown.flatMap((s) =>
					s.shows.map((e) => [s.permission, e.entity, e.ways.map((w) => mdCell(w)).join('; '), s.beyond.filter((b) => b.entities.includes(e.entity)).map((b) => b.role).join(', ')]),
				),
			),
			'',
		);
	}
	if (access.shownByWriting.length > 0) {
		out.push('## Who sees a row by writing it', '', "These operations answer with the whole row, and the role has no permission to read one. An update that changes nothing is enough.", '');
		out.push(...mdTable(['Entity', 'Role', 'Gets the row back from', "Doesn't have"], access.shownByWriting.map((w) => [w.entity, w.role, w.by.join(', '), w.lacks.join(', ')])), '');
	}
	if (access.links.length > 0) {
		out.push('## Links', '', "A link between two entities has no permission of its own. Each method of its service asks for one of these: what the same operation asks for through either end.", '');
		out.push(...mdTable(['Link', 'Joins', 'Read by either', 'Changed by either'], access.links.map((l) => [l.name, l.ends.join(', '), l.read.map(together).join(', '), l.write.map(together).join(', ')])), '');
	}
	if (access.feeds.length > 0) {
		out.push('## Live feeds', '', "A feed streams rows to the browser without a service, and asks for what the service would. It gives every row of the workspace, so a grant for some of them opens none.", '');
		out.push(...mdTable(['Feed', 'Opened by'], access.feeds.map((f) => [f.id, oneOf(f.read)])), '');
	}
	if (access.outside.length > 0) {
		out.push('## Without a permission', '', 'These are not operations of an entity, so the table above does not cover them.', '');
		out.push(...mdTable(['Operation', 'What decides'], access.outside.map((o) => [o.operations.join(', '), mdCell(o.decides)])), '');
	}

	if (catalog.permissions.length > 0) {
		out.push('## Permissions', '');
		out.push(
			...mdTable(
				['Permission', 'What it means', 'Why it exists', 'Checked by'],
				catalog.permissions.map((p) => [
					p.name,
					mdCell(p.note === undefined ? p.about : `${p.about} ${p.note}`),
					originLabel(p),
					p.gates.length === 0 ? 'hand-written methods' : plural(p.gates.length, 'generated operation'),
				]),
			),
			'',
		);
	}

	out.push('## Actions', '');
	out.push(...mdTable(['Action', 'What it means', 'Writes'], access.actions.map((a) => [a.name, a.about, a.writes ? 'yes' : 'no'])), '');

	if (table.contexts.length > 0) {
		out.push('## Contexts', '');
		out.push(
			...mdTable(
				['Context', 'A grant on it covers its entities', 'Entities'],
				table.contexts.map((c) => [
					c.name,
					c.grantChildrenAutomatically ? 'yes, including ones added later' : 'no: a grant lists them',
					c.entities.join(', '),
				]),
			),
			'',
		);
	}

	const kindChecks = kindRowChecks(catalog);
	if (kindChecks.length > 0) {
		out.push('## Checked on the row\'s kind', '');
		out.push(
			"A base's operation that reaches a kind's row also checks that kind's permission, on a row of that kind, where holding the",
			"base's doesn't mean holding the kind's: the base doesn't pass its grants on, the kind is in another context, or one of the two is a part.",
			'',
		);
		out.push(...mdTable(['Operation', 'Also checks'], kindChecks.map((k) => [`\`${k.operation}\``, k.checks.join('; ')])), '');
	}

	const more = askedTogether(catalog);
	if (more.length > 0) {
		out.push('## Asks for more than one', '', 'An operation that needs every permission in its row.', '');
		out.push(...mdTable(['Operation', 'Needs'], more.map((m) => [`\`${m.operation}\``, m.needs])), '');
	}

	if (catalog.ungated.length > 0) {
		out.push('## Not gated by codegen', '');
		out.push("Service methods codegen didn't generate and can't vouch for, by why:", '');
		for (const group of ungatedGroups(catalog)) {
			out.push(`- ${mdCell(group.reason)}:`);
			for (const e of group.entities) out.push(`  - \`${e.entity}\`: ${e.methods.map((m) => `\`${m}\``).join(', ')}`);
		}
		out.push('');
	}
	return out.join('\n');
}

// ============================================================================
// Write
// ============================================================================

export interface EmitAccessResult {
	permissionsFile: string;
	docFile: string;
	permissionsContent: string;
	docContent: string;
}

/** Write (or, on a dry run, plan) both files into the generated directory. A failed write names its file. */
export function emitAccess(access: ProjectAccess, generatedDir: string, opts: { dryRun?: boolean } = {}): EmitAccessResult {
	const result: EmitAccessResult = {
		permissionsFile: path.join(generatedDir, PERMISSIONS_FILE),
		docFile: path.join(generatedDir, ACCESS_DOC_FILE),
		permissionsContent: renderPermissionsModule(access),
		docContent: renderAccessMarkdown(access),
	};
	if (!opts.dryRun) {
		writeGeneratedFile(result.permissionsFile, result.permissionsContent);
		writeGeneratedFile(result.docFile, result.docContent);
	}
	return result;
}
