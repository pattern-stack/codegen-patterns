/**
 * Every call a generated use case makes on its service is one the generated service takes: the method is declared there, it
 * has room for the arguments, none it needs is missing, and an option handed over by name is one it names.
 *
 * The service declares its own methods (LAYER-2, LAYER-3b) and the use cases are rendered from other templates, so the two
 * can disagree without a conflict in a merge and without a red byte golden, which pins each file by itself. This happened:
 * the update of an entity with custom fields was handed a fourth argument that the service's `update` didn't have. Only a
 * smoke compiles such an entity. This reads the text; `tsc` in the smokes still holds the types.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { Node, Project, SyntaxKind, type ClassDeclaration } from 'ts-morph';

import { baselineSet, type DefinitionSet } from './_inputs';
import { renderEntities } from './_render';
import { RENDER_MATRIX } from './_render-matrix';

const SETS: { id: string; set: DefinitionSet; entities: readonly string[] }[] = [
	{ id: 'baseline', set: baselineSet(), entities: baselineSet().entities.map((d) => d.entity.name) },
	...RENDER_MATRIX.map((c) => ({ id: c.id, set: c, entities: c.entities.map((d) => d.entity.name) })),
];

interface Checked {
	/** `UpdateLeadUseCase: service.update/4`, for each call looked at. */
	calls: string[];
	problems: string[];
}

/** The class every generated service extends, read from the runtime. */
const baseService = new Project({ skipAddingFilesFromTsConfig: true })
	.addSourceFileAtPath(join(import.meta.dir, '../../../runtime/base-classes/base-service.ts'))
	.getClassOrThrow('BaseService');

function checkCalls(files: ReadonlyMap<string, string>): Checked {
	const project = new Project({ useInMemoryFileSystem: true, skipFileDependencyResolution: true, compilerOptions: { noResolve: true } });
	const classes: { path: string; cls: ClassDeclaration }[] = [];
	for (const [path, text] of files) {
		for (const cls of project.createSourceFile(`/${path}`, text).getClasses()) classes.push({ path, cls });
	}
	const services = new Map(classes.filter(({ path }) => path.endsWith('.service.ts')).map(({ cls }) => [cls.getName()!, cls]));
	const out: Checked = { calls: [], problems: [] };

	for (const { path, cls } of classes) {
		if (!path.includes('/use-cases/')) continue;
		// The services it is constructed with: its own, and the custom fields' value service where that is rendered too.
		const injected = new Map(
			cls.getConstructors().flatMap((c) => c.getParameters()).map((p) => [p.getName(), services.get(p.getTypeNode()?.getText() ?? '')]),
		);
		for (const call of cls.getDescendantsOfKind(SyntaxKind.CallExpression)) {
			const [, member, name] = /^this\.(\w+)\.(\w+)$/.exec(call.getExpression().getText()) ?? [];
			const service = member === undefined ? undefined : injected.get(member);
			if (service === undefined) continue;
			const args = call.getArguments();
			const at = `${cls.getName()}: ${member}.${name}/${args.length}`;
			out.calls.push(at);
			// The service's own, or its base's (`inTransaction`, which a create with parts opens).
			const method = service.getMethod(name!) ?? baseService.getMethod(name!);
			if (method === undefined) {
				out.problems.push(`${at}: ${service.getName()} declares no ${name}`);
				continue;
			}
			const params = method.getParameters();
			const needed = params.filter((p) => !p.isOptional() && !p.isRestParameter()).length;
			if (args.length < needed) out.problems.push(`${at}: ${service.getName()}.${name} needs ${needed}`);
			if (args.length > params.length && !params.some((p) => p.isRestParameter())) {
				out.problems.push(`${at}: ${service.getName()}.${name} takes ${params.length}`);
			}
			args.forEach((arg, i) => {
				const type = params[i]?.getTypeNode();
				if (!Node.isObjectLiteralExpression(arg) || !Node.isTypeLiteral(type)) return;
				const known = type.getProperties().map((p) => p.getName());
				for (const p of arg.getProperties()) {
					const key = Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p) ? p.getName() : p.getText();
					if (!known.includes(key)) out.problems.push(`${at}: ${service.getName()}.${name} has no option ${key}`);
				}
			});
		}
	}
	return out;
}

describe("a use case's calls on its service", () => {
	for (const { id, set, entities } of SETS) {
		it(`${id}: the service takes each of them as it is made`, () => {
			const { calls, problems } = checkCalls(renderEntities(set, entities));
			expect(problems).toEqual([]);
			// Every entity has its reads at least, so a sweep that found nothing would be a broken sweep.
			expect(calls.length).toBeGreaterThanOrEqual(entities.length * 2);
		});
	}

	it('an update of an entity with custom fields says they are saved beside it, and the service hands that on', () => {
		const { set, entities } = SETS.find((s) => s.id === 'matrix-eav')!;
		const files = renderEntities(set, entities);
		expect(checkCalls(files).calls).toContain('UpdateLeadUseCase: service.update/4');
		const service = [...files].find(([path]) => path.endsWith('/lead.service.ts'))![1];
		expect(service).toContain('return this.updateRow(id, patch, tx, options);');
	});

	it('names what is wrong: an argument too many, one too few, an option or a method the service lacks', () => {
		const problemsOf = (method: string, call: string) =>
			checkCalls(
				new Map([
					['m/leads/lead.service.ts', `export class LeadService { ${method} }`],
					['m/leads/use-cases/x.use-case.ts', `export class X { constructor(private readonly service: LeadService) {} execute() { return this.service.${call}; } }`],
				]),
			).problems;
		const update = 'update(id: string, patch: object, tx?: unknown) {}';
		expect(problemsOf(update, 'update(id, dto)')).toEqual([]);
		expect(problemsOf(update, 'update(id, dto, tx, { savedBeside: true })')).toEqual(['X: service.update/4: LeadService.update takes 3']);
		expect(problemsOf(update, 'update(id)')).toEqual(['X: service.update/1: LeadService.update needs 2']);
		expect(problemsOf(update, 'remove(id)')).toEqual(['X: service.remove/1: LeadService declares no remove']);
		expect(problemsOf('update(id: string, o?: { savedBeside?: boolean }) {}', 'update(id, { saved: true })')).toEqual(['X: service.update/2: LeadService.update has no option saved']);
	});
});
