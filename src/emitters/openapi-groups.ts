/**
 * `<generated>/openapi-groups.ts` (OPENAPI-GROUPS): the facts `withTagGroups` puts into the served document, the same
 * file on both targets.
 */

import path from 'node:path';

import type { OpenApiGroups } from '../../runtime/shared/openapi/tag-groups.js';
import { CODEGEN_BANNER, writeGeneratedFileIfChanged } from '../utils/generated-file.js';

export const OPENAPI_GROUPS_FILE = 'openapi-groups.ts';
export const OPENAPI_GROUPS_CONST = 'OPENAPI_GROUPS';

export function renderOpenApiGroups(groups: OpenApiGroups, openApiImport: string): string {
	return `${CODEGEN_BANNER}

/** The API document's tags and their groups, one per bounded context: \`withTagGroups(document, ${OPENAPI_GROUPS_CONST})\`. */
import type { OpenApiGroups } from '${openApiImport}';

export const ${OPENAPI_GROUPS_CONST}: OpenApiGroups = ${JSON.stringify(groups, null, 2)};
`;
}

export interface EmitOpenApiGroupsResult {
	file: string;
	content: string;
}

/** Write (or, on a dry run, plan) the file into the generated directory. */
export function emitOpenApiGroups(
	groups: OpenApiGroups,
	generatedDir: string,
	openApiImport: string,
	{ dryRun = false }: { dryRun?: boolean } = {},
): EmitOpenApiGroupsResult {
	const result = { file: path.join(generatedDir, OPENAPI_GROUPS_FILE), content: renderOpenApiGroups(groups, openApiImport) };
	if (!dryRun) writeGeneratedFileIfChanged(result.file, result.content);
	return result;
}
