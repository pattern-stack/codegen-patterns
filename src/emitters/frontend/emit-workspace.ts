/**
 * Frontend emitter — `workspace.ts`: how a request names its workspace (ID-1), when the project has `identity:`.
 *
 * ONE function puts it on a request, by `identity.workspace_from`, and every request the generated code makes goes
 * through it. The app says which workspace in its auth module (`getWorkspaceId`), beside the authorization header. The
 * header's name and the path's prefix are the server's own (`runtime/subsystems/identity/workspace-sources.ts`).
 *
 * Without `identity:` nothing is emitted.
 */

import { join } from 'node:path';
import type { WorkspaceSourceName } from '../../../runtime/subsystems/identity/names';
import { pathWorkspaceSource, WORKSPACE_HEADER } from '../../../runtime/subsystems/identity/workspace-sources';
import { rowFor } from '../../utils/keyed-row';
import type { FrontendEmitContext } from './types';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

export const WORKSPACE_MODULE = 'workspace';

/** What each source's row puts on a request that names a workspace: the request's new value, as emitted text. */
const WORKSPACE_ROWS: Readonly<Record<WorkspaceSourceName, { comment: string; named: string }>> = {
	header: {
		comment: `in the \`${WORKSPACE_HEADER}\` header`,
		named: `{ path: request.path, headers: { ...request.headers, '${WORKSPACE_HEADER}': workspaceId } }`,
	},
	path: {
		comment: 'in front of the path',
		named: `{ path: \`${pathWorkspaceSource().routePrefix.replace(':workspaceId', '${encodeURIComponent(workspaceId)}')}\${request.path}\`, headers: request.headers }`,
	},
};

/** `workspace.ts` for one source. */
export function buildWorkspaceFile(source: WorkspaceSourceName, ctx: FrontendEmitContext): string {
	const row = rowFor('identity.workspace_from', WORKSPACE_ROWS, source);
	const body = `import { getWorkspaceId } from '${ctx.config.authImport}';

/** A request as it is about to be sent: \`path\` is the route's, with no base URL in front. */
export interface WorkspaceRequest {
	path: string;
	headers: globalThis.Record<string, string>;
}

/**
 * Names the workspace a request acts in, ${row.comment} (\`identity.workspace_from: ${source}\`). Which one is the app's
 * \`getWorkspaceId\`. When that says \`null\` the request names none, and the server decides.
 */
export function inWorkspace(request: WorkspaceRequest): WorkspaceRequest {
	const workspaceId = getWorkspaceId();
	if (!workspaceId) return request;
	return ${row.named};
}
`;
	return withBanner('codegen.config.yaml (identity)', body);
}

/** Emit `workspace.ts` into `<outDir>`. Returns the written paths: none without `identity:`. */
export function emitWorkspace(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const source = ctx.config.workspaceFrom;
	if (source === null) return [];
	const path = join(outDir, `${WORKSPACE_MODULE}.ts`);
	write(path, buildWorkspaceFile(source, ctx));
	return [path];
}
