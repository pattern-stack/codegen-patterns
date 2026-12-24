/**
 * The schema files a template writes from the app's config (`multi_tenant`). The runtime copy never writes one for its
 * own subsystem, and never over one as another subsystem's dependency: the package's source has every column.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { SubsystemName } from './subsystem-detect.js';

export const TEMPLATED_SCHEMAS: Readonly<Partial<Record<SubsystemName, string>>> = {
	events: 'domain-events.schema.ts',
	integration: 'integration-audit.schema.ts',
	auth: 'auth-oauth-state.schema.ts',
};

/**
 * Whether `dest` is a schema its template has written: the owner is installed and the file is there. Where the owner
 * isn't installed, the file is only a dependency's copy, and is written and refreshed as one.
 */
export function writtenByTemplate(installed: readonly SubsystemName[]): (dest: string) => boolean {
	const owned = installed.flatMap((name) => {
		const file = TEMPLATED_SCHEMAS[name];
		return file ? [path.join(path.sep, name, file)] : [];
	});
	return (dest) => owned.some((file) => dest.endsWith(file)) && fs.existsSync(dest);
}
