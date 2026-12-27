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
import { cliAnswer } from './cli-answer.js';

export async function getAccess(projectDir: string): Promise<AccessResponse> {
	const { access } = await cliAnswer<{ access: ProjectAccess }>(['project', 'access'], projectDir, 'access');
	return { access };
}
