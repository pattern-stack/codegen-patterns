/**
 * Semantic output helpers. Commands call these rather than reaching into theme/icons.
 *
 * An error is printed whole: what fixes it is often at its end (ACCESS-2c-1's lines to paste).
 * All helpers no-op in JSON mode; `printError` keeps its message there, for `runCli` to say.
 */

import { theme } from './theme.js';
import { icons } from './icons.js';
import { isJsonMode, keepError } from './json.js';

export function printSuccess(msg: string): void {
	if (isJsonMode()) return;
	console.log(`${theme.success(icons.success)} ${msg}`);
}

export function printError(msg: string): void {
	if (isJsonMode()) {
		keepError(msg);
		return;
	}
	console.error(`${theme.error(icons.error)} ${msg}`);
}

export function printWarning(msg: string): void {
	if (isJsonMode()) return;
	console.warn(`${theme.warning(icons.warning)} ${msg}`);
}

export function printInfo(msg: string): void {
	if (isJsonMode()) return;
	console.log(`${theme.system(icons.info)} ${msg}`);
}

export function printMuted(msg: string): void {
	if (isJsonMode()) return;
	console.log(theme.muted(msg));
}
