/**
 * `apiSurface.commands` (H-1): one command per use case but a declarative query, over the baseline set — its name,
 * effect, input and, when routed, how a request carries the input.
 */
import { describe, expect, it } from 'bun:test';
import { RequestMethod } from '@nestjs/common';
import { RouterResponseController } from '@nestjs/core/router/router-response-controller';
import { SUCCESS_STATUS } from '../../../runtime/commands';
import { baselineSet, deriveSet } from './_inputs';
import { renderEntities } from './_render';

/** The status Nest sends for a handler with no `@HttpCode`: Nest's own rule, read from Nest. */
const nestStatus = (verb: 'GET' | 'POST' | 'PATCH' | 'DELETE'): number =>
	RouterResponseController.prototype.getStatusByMethod.call(null, RequestMethod[verb]);

const surfaces = deriveSet(baselineSet());

describe('apiSurface.commands', () => {
	it('lists every use case but a declarative query, once, in use-case order', () => {
		for (const s of surfaces.values()) {
			expect(s.commands.map((c) => c.useCase)).toEqual(s.useCases.filter((u) => u.kind !== 'query').map((u) => u.className));
			expect(new Set(s.commands.map((c) => c.name)).size).toBe(s.commands.length);
		}
	});

	it('names, effects and inputs by kind', () => {
		const contact = surfaces.get('contact')!;
		const byKind = Object.fromEntries(contact.commands.map((c) => [c.kind, c]));
		expect(byKind.create).toMatchObject({ name: 'contact create', effect: 'side-effect', useCaseKey: 'create', input: { dto: 'create', id: false } });
		expect(byKind.update).toMatchObject({ effect: 'idempotent', input: { dto: 'update', id: true } });
		expect(byKind.delete).toMatchObject({ effect: 'side-effect', input: { id: true } });
		expect(byKind.find_by_id).toMatchObject({ name: 'contact find', effect: 'read', useCaseKey: 'findById', input: { id: true, include: true } });
		expect(byKind.list).toMatchObject({ effect: 'read', input: { include: true, query: 'list' } });
		expect(contact.commandsConst).toBe('contactCommands');
	});

	it("the Nest controllers send the command's status: an @HttpCode exactly where Nest's own differs (HTTP-1)", () => {
		const set = baselineSet();
		const sources = [...renderEntities(set, set.entities.map((d) => d.entity.name)).values()];
		for (const s of surfaces.values()) {
			for (const c of s.commands.filter((c) => c.http)) {
				const { controller, handler } = s.http.routes.find((r) => r.useCase === c.useCase)!;
				const source = sources.find((text) => text.includes(`export class ${controller} {`))!;
				const decorators = source.slice(0, source.indexOf(`  async ${handler}(`)).split('\n\n').at(-1)!;
				const printed = /@HttpCode\((\d+)\)/.exec(decorators)?.[1];
				expect([c.name, printed]).toEqual([c.name, c.http!.success === nestStatus(c.http!.verb) ? undefined : String(c.http!.success)]);
			}
		}
	});

	it("a routed command's binding and status follow its route", () => {
		for (const s of surfaces.values()) {
			for (const c of s.commands) {
				const route = s.http.routes.find((r) => r.useCase === c.useCase);
				if (!route) {
					expect(c.http).toBeUndefined();
					continue;
				}
				expect(c.http).toMatchObject({ verb: route.verb, path: route.path });
				expect(c.http!.success).toBe(SUCCESS_STATUS[c.http!.verb]);
				expect([c.http!.tag, s.http.tag]).toEqual([s.plural, s.plural]);
				expect(c.http!.binding.path).toEqual(c.input.id ? ['id'] : []);
				expect(c.http!.binding.body).toBe(c.input.dto !== undefined);
				// A read's schema sees the whole query, so a key it doesn't take is refused (HTTP-1).
				expect(c.http!.binding.query).toEqual(c.effect === 'read' ? 'all' : []);
				// The include resolves against the route's own allowlist key.
				expect(c.includeRoute).toBe(route.includeRoute);
			}
		}
	});
});
