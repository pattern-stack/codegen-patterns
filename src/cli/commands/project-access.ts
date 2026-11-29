/**
 * `codegen project access` (ACCESS-1, ADR-049 §4): who can do what. The permission catalog derived from the entity
 * YAML, the roles and grants from `codegen.config.yaml`, and the resolved table, role by permission, with where each
 * tick came from. Works under either wiring, with no build. `--check` exits 1 naming each problem: a grant that names
 * something that does not exist, or a permission no role is granted and `access.nobody` does not list.
 */

import fs from 'node:fs';
import { Command, Option } from 'clipanion';

import { definitionSetRejections } from '../shared/entity-render.js';
import { printRejections, rejectionEntry } from '../shared/run-rejections.js';
import { loadContext } from '../shared/context.js';
import { projectAccess } from '../shared/project-access.js';
import { projectLayout } from '../shared/project-layout.js';
import { formatAccessTable } from '../../emitters/access/index.js';
import type { ProjectAccess } from '../../derived/access/index.js';
import { printError, printInfo, printSuccess, printWarning } from '../ui/output.js';
import { isJsonMode, printJson, setJsonMode } from '../ui/json.js';

/**
 * A failure before there is a table to print. JSON mode gets `{ command, status: 'error', error }`, never an empty
 * stdout: Studio forwards `error` as its response's detail.
 */
function reportAccessError(error: string): 1 {
	if (isJsonMode()) printJson({ command: 'project access', status: 'error', error });
	else printError(error);
	return 1;
}

export class ProjectAccessCommand extends Command {
	static paths = [['project', 'access']];
	static usage = Command.Usage({
		description: 'Print who can do what: every permission, every role, and where each grant comes from (ADR-049)',
		details: `
			Derived from the YAML alone, with no build. A permission is \`<entity>.<action>\`: the built-in actions (read,
			create, update, delete) for the operations an entity generates, and the ones its YAML declares
			(\`permissions:\`). Roles, grant sets and \`default_role\` come from the \`access:\` block of codegen.config.yaml.

			The same table is written to \`<generated>/ACCESS.md\` by \`entity new\`, and \`<generated>/permissions.ts\` carries
			it as types and data.

			\`--check\` exits 1 when a grant names something that does not exist, or a permission is granted to no role and
			\`access.nobody\` does not list it.
		`,
		examples: [
			['Print the table', 'codegen project access'],
			['Fail on a bad grant or an ungranted permission (CI)', 'codegen project access --check'],
			['As JSON', 'codegen project access --json'],
		],
	});

	check = Option.Boolean('--check', false);
	json = Option.Boolean('--json', false);
	cwd = Option.String('--cwd', { required: false });
	configPath = Option.String('--config', { required: false });

	async execute(): Promise<number> {
		if (this.json) setJsonMode(true);
		const ctx = await loadContext({ cwd: this.cwd, configPath: this.configPath, json: this.json, skipDetection: true });

		const entitiesDir = projectLayout(ctx.cwd, ctx.config).entities;
		if (!fs.existsSync(entitiesDir)) return reportAccessError(`Entity directory not found: ${entitiesDir}`);
		// The same pre-flight `entity new` runs: a definition that does not validate has no surface to derive from.
		const rejections = definitionSetRejections(ctx);
		if (rejections.length > 0) {
			if (!isJsonMode()) {
				printRejections(rejections);
				return 1;
			}
			return reportAccessError(
				rejections
					.map(rejectionEntry)
					.map((f) => [`${f.name ?? 'definition'} — ${f.message}`, ...f.details.map((d) => `   • ${d}`)].join('\n'))
					.join('\n'),
			);
		}

		let access: ProjectAccess;
		try {
			access = await projectAccess(ctx, { entitiesDir });
		} catch (err: unknown) {
			return reportAccessError(err instanceof Error ? err.message : String(err));
		}

		const failed = this.check && access.issues.length > 0;
		if (isJsonMode()) {
			printJson({ command: 'project access', ok: access.issues.length === 0, access });
			return failed ? 1 : 0;
		}

		for (const line of formatAccessTable(access)) console.log(line);
		console.log('');
		if (access.issues.length === 0) {
			if (access.table.configured) {
				printSuccess(`${access.catalog.permissions.length} permissions; each is granted to a role or listed under nobody.`);
			} else {
				printInfo(`${access.catalog.permissions.length} permissions; no roles declared.`);
			}
			return 0;
		}
		for (const issue of access.issues) {
			const line = `${issue.at}: ${issue.message}`;
			if (issue.rule === 'reference' || failed) printError(line);
			else printWarning(line);
		}
		return failed ? 1 : 0;
	}
}
