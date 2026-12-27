/**
 * `<generated>/trpc.ts` (TRPC-1): a procedure per command, one line each, and the router's type, which is what a client
 * imports. Names, effects and order are the derivation's; the only code that knows tRPC is `runtime/trpc.ts`.
 */
import { trpcRouterKey } from '../../derived/api/names.js';
import type { DayMap } from '../../../runtime/days.js';
import type { EntityCommand } from '../../derived/api/types.js';
import { rowFor } from '../../utils/keyed-row.js';
import type { WayInInput, WayInRenderer } from './index.js';

/** Names tRPC refuses for a router or a procedure (they would make the router look like a function or a promise). */
const TRPC_RESERVED: readonly string[] = ['then', 'call', 'apply'];

/** A procedure's kind, by its command's effect: a read is a query, anything else a mutation. */
const PROCEDURE_KINDS: Readonly<Record<EntityCommand['effect'], 'query' | 'mutation'>> = {
	read: 'query',
	idempotent: 'mutation',
	'side-effect': 'mutation',
};

/** One procedure: its name, what declares it (for a refusal), and the call that builds it. */
interface Procedure {
	readonly name: string;
	readonly owner: string;
	readonly call: string;
	readonly kind: 'query' | 'mutation';
}

/** What writes the days of each command's result: a page of the entity's rows, a row of it (or a list), or nothing at all. */
const DAY_WRITERS: Readonly<Record<EntityCommand['kind'], 'pageWithDays' | 'withDays' | null>> = {
	find_by_id: 'withDays',
	list: 'pageWithDays',
	search: 'pageWithDays',
	create: 'withDays',
	update: 'withDays',
	delete: null,
	find_by_id_with_fields: 'withDays',
	list_with_fields: 'withDays',
};

/** The argument that writes a result's days, when the entity's rows can hold one. */
function written(days: DayMap, plural: string, command: EntityCommand): string {
	const writer = rowFor('command', DAY_WRITERS, command.kind);
	return writer === null || !Object.hasOwn(days, plural) ? '' : `, (result) => ${writer}(DAYS, '${plural}', result)`;
}

/** Every router key with its procedures: the entities' by name, then the hand-written ones, joining a key both have. */
function routers(input: WayInInput): Map<string, Procedure[]> {
	const byKey = new Map<string, Procedure[]>();
	const add = (key: string, procedure: Procedure) => {
		if (TRPC_RESERVED.includes(key) || TRPC_RESERVED.includes(procedure.name)) {
			throw new Error(
				`[codegen] trpc: ${procedure.owner} would be '${key}.${procedure.name}', and tRPC keeps ${TRPC_RESERVED.map((w) => `'${w}'`).join(', ')} for itself. ` +
					`Give it another plural, or leave trpc out of its expose:.`,
			);
		}
		const procedures = byKey.get(key) ?? [];
		const taken = procedures.find((p) => p.name === procedure.name);
		if (taken) throw new Error(`[codegen] trpc: ${taken.owner} and ${procedure.owner} would both be '${key}.${procedure.name}'; rename one`);
		byKey.set(key, [...procedures, procedure]);
	};
	for (const e of input.entities) {
		e.commands.forEach((command, index) => {
			const kind = rowFor('effect', PROCEDURE_KINDS, command.effect);
			add(trpcRouterKey(e.plural), {
				name: command.procedure,
				owner: `entity '${e.entity}'`,
				kind,
				call: `${kind}('${command.name}', ${e.commandsConst}[${index}], (app: App) => app.module('${e.module}').${e.key}.useCases${written(input.days, e.plural, command)})`,
			});
		});
	}
	for (const list of input.handWritten) {
		for (const { index, command, name, effect } of list.offered) {
			const [key, procedure, ...more] = name.split('.');
			if (!key || !procedure || more.length > 0) {
				throw new Error(`[codegen] trpc: command '${command}' names the procedure '${name}'; write '<router>.<procedure>'`);
			}
			const kind = rowFor('effect', PROCEDURE_KINDS, effect);
			add(key, { name: procedure, owner: `command '${command}'`, kind, call: `${kind}('${command}', ${list.listConst}[${index}], (app: App) => ${list.apis})` });
		}
	}
	return byKey;
}

export const trpcRenderer: WayInRenderer = {
	file(input) {
		const byKey = routers(input);
		const kinds = [...new Set([...byKey.values()].flat().map((p) => p.kind))].sort();
		const calls = [...byKey.values()].flat().map((p) => p.call).join('\n');
		const dayWriters = ['pageWithDays', 'withDays'].filter((name) => calls.includes(` ${name}(DAYS`));
		const lists = input.handWritten.map((h) => h.listConst);
		return `${input.banner}
/**
 * The tRPC router (TRPC-1): each command exposed to tRPC as a procedure, a query when it reads and a mutation when it
 * writes. A client imports the type alone: \`createTRPCClient<AppRouter>(…)\`.
 */
import { ${[...kinds, 'router', 'trpcWayIn'].sort().join(', ')} } from '${input.runtimeImport}';
import type { RequesterPort, WayInHandler } from '${input.requesterImport}';
import ${lists.length > 0 ? `{ ${[...lists, 'type App'].join(', ')} }` : 'type { App }'} from '${input.commandsImport}';
${dayWriters.length > 0 ? `import { ${dayWriters.join(', ')}, type DayMap } from '${input.daysImport}';\n` : ''}${input.entities.map((e) => `import { ${e.commandsConst} } from '${e.commandsImport}';\n`).join('')}${dayWriters.length > 0 ? `
/** Where a result holds a day with no time, per table: it is sent as \`2027-03-12\`, not as a moment. */
const DAYS: DayMap = {
${Object.entries(input.days).map(([table, { days, relations }]) => `  ${table}: { days: [${days.map((d) => `'${d}'`).join(', ')}], relations: {${Object.entries(relations).map(([key, to]) => ` ${key}: '${to}'`).join(',')}${Object.keys(relations).length > 0 ? ' ' : ''}} },\n`).join('')}};
` : ''}
export const appRouter = router({
${[...byKey].map(([key, procedures]) => `  ${key}: router({\n${procedures.map((p) => `    ${p.name}: ${p.call},\n`).join('')}  }),\n`).join('')}});

export type AppRouter = typeof appRouter;

/** The router as \`createApp\` mounts it. \`requester\` says who each request is from; null where nothing depends on it. */
export function trpcHandler(app: App, requester: RequesterPort | null): WayInHandler {
  return trpcWayIn(appRouter, app, requester, app.system('access'));
}
`;
	},
};
