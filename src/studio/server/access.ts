/**
 * `GET /api/access` (ACCESS-1, ADR-049 §4).
 *
 * Shells the real CLI, `project access --json`, and returns its `access` payload: the permission catalog, the roles
 * and the resolved table with where each tick came from. The derivation is the generator's (`src/derived/access/`);
 * the server holds no second copy of it.
 *
 * Its own route, as `/api/surface` is: a grant that names something that does not exist must not blank the canvas.
 * Problems in the declarations are part of the payload (`access.issues`), not a failure: the tab shows them beside
 * the table. Only a run with no table at all (an invalid definition, a pattern that fails to load) is a 502.
 */

import type { AccessResponse, ProjectAccess } from '../shared/api.js';
import { runCliJson } from './cli-runner.js';
import { CliFailureError } from './graph.js';

/** The `project access --json` envelope: the table on success, `{ status: 'error', error }` when there is none. */
interface AccessCliPayload {
	command: string;
	ok?: boolean;
	access?: ProjectAccess;
	status?: 'error';
	error?: string;
}

export async function getAccess(projectDir: string): Promise<AccessResponse> {
	const result = await runCliJson<AccessCliPayload>(['project', 'access'], { cwd: projectDir });
	const payload = result.payload;
	if (payload?.status === 'error' && typeof payload.error === 'string' && payload.error !== '') {
		throw new CliFailureError('project access', payload.error);
	}
	// A missing payload, or one without its `access`, is a failure, never `{}`.
	if (!payload?.access) {
		throw new CliFailureError('project access', result.stderr || result.stdout);
	}
	return { access: payload.access };
}
