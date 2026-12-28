/**
 * HTTP-1: the API document says what is sent. Every generated operation is filed under its entity's `plural:`, has an id
 * of its own and names the status its command answers with, and a search documents the keys it takes. Read off every
 * generated entity of the baseline and the render matrix, then off a real Nest document. The parity gate holds the Hono
 * app's document to Nest's.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { Module, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import { nestDecorators, openApiPathSpec } from '../../../templates/_shared/openapi-operations.mjs';
import { SUCCESS_STATUS, type CommandHttp } from '../../../runtime/commands';
import { anyClass, evaluate } from './_evaluate';
import { baselineSet, type DefinitionSet } from './_inputs';
import { backendLocalsFor, renderAllBackendFiles } from './_render';
import { RENDER_MATRIX } from './_render-matrix';

interface Operation {
	command: { kind: string; http: CommandHttp };
	items: { kind: string; name?: string; status?: number; tag?: string; operationId?: string; summary?: string }[];
}
const operationsOf = (set: DefinitionSet, entity: string): Operation[] => backendLocalsFor(set, entity).openApiOperations as Operation[];
const SETS: [string, DefinitionSet][] = [['baseline', baselineSet()], ...RENDER_MATRIX.map((m): [string, DefinitionSet] => [m.id, m])];

describe('every generated operation', () => {
	for (const [id, set] of SETS) {
		it(`${id}: its entity's tag, a unique id, its command's status, and both refusals`, () => {
			const ids: string[] = [];
			for (const { entity } of set.entities) {
				for (const { command, items } of operationsOf(set, entity.name)) {
					const [operation, ...rest] = items;
					expect(operation).toMatchObject({ kind: 'operation', tag: entity.plural });
					expect(operation!.summary).not.toBe('');
					ids.push(operation!.operationId!);
					// One success, and it is the one the route sends.
					const documented = rest.flatMap((i) => (i.kind === 'response' && i.status! < 300 ? [i.status!] : []));
					expect(documented).toEqual([command.http.success]);
					expect(command.http.success).toBe(SUCCESS_STATUS[command.http.verb]);
					// Its service asks who is there and what they may do, so the document says both answers, on Nest and on Hono.
					const [nest, hono] = [nestDecorators(items), openApiPathSpec({ items }).responses];
					// A write can be given up for another one (RETRY-1), and its 409 says so.
					if (command.http.verb !== 'GET') expect((hono['409'] as { description: string }).description).toContain('code try_again');
					for (const refused of [401, 403]) {
						expect(nest).toContain(`@ApiResponse({ status: ${refused}, schema: { $ref: '#/components/schemas/ErrorResponseDto' } })`);
						expect(hono[refused]).toEqual({ description: '', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponseDto' } } } });
					}
				}
			}
			expect(ids).toEqual([...new Set(ids)]);
		});
	}
});

describe('the Nest document', () => {
	const documentOf = async (matrixId: string, controllers: Record<string, string>) => {
		const set = RENDER_MATRIX.find((m) => m.id === matrixId)!;
		const files = renderAllBackendFiles(set, set.entities.map((d) => d.entity.name));
		const useCases = anyClass();
		const classes: Type[] = [];
		for (const [name, path] of Object.entries(controllers)) classes.push((await evaluate(files, path, { '.use-case.ts': useCases }))[name] as Type);
		const params = classes.flatMap((c) => Reflect.getMetadata('design:paramtypes', c) as Type[]);
		@Module({ controllers: classes, providers: [...new Set(params)].map((provide) => ({ provide, useValue: {} })) })
		class AppModule {}
		const app = await NestFactory.create(AppModule, { logger: false });
		try {
			return SwaggerModule.createDocument(app, new DocumentBuilder().build());
		} finally {
			await app.close();
		}
	};

	it('a search has its summary, paging, filters, refusal and security', async () => {
		const { paths } = await documentOf('matrix-api-includes', {
			TaskController: 'src/modules/tasks/task.controller.ts',
			TaskSearchController: 'src/modules/tasks/task-search.controller.ts',
		});
		const search = paths['/tasks/search']!.get!;
		expect(search).toMatchObject({ operationId: 'searchTasks', summary: 'Search tasks', tags: ['tasks'], security: [{ bearer: [] }] });
		expect((search.parameters as { name: string }[]).map((p) => p.name).sort()).toEqual(['cursor', 'page', 'pageSize', 'projectId', 'search', 'sort_by', 'sort_order']);
		expect(search.parameters).toContainEqual({
			name: 'projectId',
			in: 'query',
			required: false,
			schema: { type: 'string', format: 'uuid' },
			description: 'Only rows whose projectId is this.',
		});
		expect(Object.keys(search.responses)).toEqual(['200', '400', '401', '403']);
		expect(paths['/tasks']!.get).toMatchObject({ operationId: 'listTasks', tags: ['tasks'] });
	});

	it("a delete is a 204, a list is named by the YAML's plural, and its sort_by says the default the entity has", async () => {
		const { paths } = await documentOf('matrix-self-fk', { CategoryController: 'src/modules/categories/category.controller.ts' });
		expect(Object.keys(paths['/categories/{id}']!.delete!.responses).filter((s) => s.startsWith('2'))).toEqual(['204']);
		const list = paths['/categories']!.get!;
		expect(list.operationId).toBe('listCategories');
		expect((list.parameters as { name: string; description: string }[]).find((p) => p.name === 'sort_by')!.description).toBe(
			"A column of the answer to sort by (default 'id').",
		);
	});
});
