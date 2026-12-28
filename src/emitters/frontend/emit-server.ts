/**
 * Frontend emitter: `server.ts`, how a request reaches the app. The base URL, the sign-in and the workspace are put on in
 * one place, and both halves of the browser go through it: the REST client (`api/client.ts`) and the feeds (`sync/live.ts`).
 */

import { join } from 'node:path';
import type { FrontendEmitContext } from './types';
import { WORKSPACE_MODULE } from './emit-workspace';
import { withBanner, writeFile, type WriteFile } from './emit-utils';

export const SERVER_MODULE = 'server';

export function buildServerFile({ config }: FrontendEmitContext): string {
	const named = config.workspaceFrom !== null;
	const imports = [
		...(config.apiBaseUrlImport ? [`import { API_BASE_URL } from '${config.apiBaseUrlImport}';`] : []),
		...(config.authFunction ? [`import { ${config.authFunction} } from '${config.authImport}';`] : []),
		...(named ? [`import { inWorkspace } from './${WORKSPACE_MODULE}';`] : []),
	];
	const headers = config.authFunction ? `{ Authorization: ${config.authFunction}() }` : '{}';
	const request = `{ path, headers: ${headers} }`;
	const body = `${imports.length > 0 ? `${imports.join('\n')}\n\n` : ''}const BASE_URL = ${config.apiBaseUrlImport ? 'API_BASE_URL' : `'${config.apiUrl}'`};

/**
 * Where a request for \`path\` goes, and the headers that say who asks${named ? ' and in which workspace' : ''}. Every request the generated code makes is
 * made from this, REST and live feeds alike, and asks for it anew each time: a sign-in may have been renewed since the last.
 */
export function toServer(path: string): { url: string; headers: globalThis.Record<string, string> } {
	const sent = ${named ? `inWorkspace(${request})` : request};
	return { url: \`\${BASE_URL}\${sent.path}\`, headers: sent.headers };
}
`;
	return withBanner('the entity set', body);
}

/** Emit `server.ts` into `<outDir>`. Returns the written paths. */
export function emitServer(ctx: FrontendEmitContext, outDir: string, write: WriteFile = writeFile): string[] {
	const path = join(outDir, `${SERVER_MODULE}.ts`);
	write(path, buildServerFile(ctx));
	return [path];
}
