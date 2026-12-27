/**
 * Every entity's tenant column, resolved over the parsed set (#791, #868): a column that collides with a behavior's, a
 * tenant field that is not a uuid, one that says neither `required: true` nor `nullable: true`, and
 * `tenant_scoped: { nullable: true }` beside a declared column. The rules and their words are `resolveTenancy`'s
 * (`src/schema/tenancy.ts`); generation throws them. This only reports them for the whole set at once, so
 * `entity validate` says what `entity new` would refuse.
 *
 * Pure: it never throws and returns issues; the CLI surfaces them.
 */

import type { AnalysisIssue, ParsedEntity } from '../analyzer/types.js';
import { resolveTenancy } from '../schema/tenancy.js';
import { tenancyInput } from './validate-inheritance.js';

export interface ValidateTenancyOptions {
	/** The project's `tenancy.column`, resolved by the caller through `TenancyConfigSchema` (the one owner of the default). */
	tenancyColumn: string;
}

export function validateTenancy(entities: ParsedEntity[], options: ValidateTenancyOptions): AnalysisIssue[] {
	const issues: AnalysisIssue[] = [];
	for (const e of entities) {
		try {
			resolveTenancy(e.name, tenancyInput(e), options.tenancyColumn);
		} catch (err) {
			issues.push({
				severity: 'error',
				type: 'tenant_column',
				entity: e.name,
				message: err instanceof Error ? err.message : String(err),
				path: e.sourcePath,
			});
		}
	}
	return issues;
}
