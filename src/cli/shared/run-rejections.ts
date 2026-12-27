/**
 * Pre-flight rejections — one implementation for every command that refuses to
 * write from a broken input (CLI-0 #627, JOBS-2 #664, CLI-1).
 *
 * A rejection is `{ file, message, details }`: printed in every mode, on stderr
 * (`printError` `<basename> — <message>`, one bullet per detail; JSON mode
 * carries it in the payload too), and, when the command stops on it, reported
 * as the `stopped: 'pre-flight'` payload. `entity new` collects per-entity
 * rejections (schema, `emits:`, `roles:`) and run-level ones (job YAML, a job
 * whose integration subsystem is not installed, app pattern file, provider
 * YAML); `orchestration gen` collects pattern files.
 */

import path from 'node:path';

import type { AnalysisIssue } from '../../analyzer/types.js';
import type { AccessFix } from '../../derived/access/types.js';
import { printError, printInfo } from '../ui/output.js';
import { isJsonMode, printJson } from '../ui/json.js';

/** One rejected input. `file` is `null` only for an issue no file carries. */
export interface RunRejection {
	file: string | null;
	message: string;
	details?: string[];
	/** What to write in the config, when a permission no role is granted is why (ACCESS-2c-1). */
	fix?: AccessFix;
}

/** One failed target, as a `--json` payload reports it. */
export interface RejectionEntry {
	name: string | null;
	file: string | null;
	message: string;
	details: string[];
	fix?: AccessFix;
}

export function rejectionEntry(r: RunRejection): RejectionEntry {
	return {
		name: r.file === null ? null : path.basename(r.file),
		file: r.file,
		message: r.message,
		details: r.details ?? [],
		...(r.fix ? { fix: r.fix } : {}),
	};
}

/**
 * Error-severity issues → one rejection per file (`issue.path`): the file's
 * first issue is the message, the rest are details. An issue with no path
 * groups under `file: null`.
 */
export function issueRejections(issues: AnalysisIssue[]): Array<RunRejection & { details: string[] }> {
	const byFile = new Map<string | null, string[]>();
	for (const issue of issues) {
		if (issue.severity !== 'error') continue;
		const file = issue.path ?? null;
		const reasons = byFile.get(file) ?? [];
		reasons.push(issue.message);
		byFile.set(file, reasons);
	}
	return [...byFile].map(([file, reasons]) => ({
		file,
		message: reasons[0]!,
		details: reasons.slice(1),
	}));
}

/** A refusal's own text as a rejection: its first line is the message, each further line a detail. */
export function textRejection(file: string | null, text: string): RunRejection {
	const [message = '', ...details] = text.split('\n').map((line) => line.trim()).filter(Boolean);
	return { file, message, details };
}

/**
 * Rejections as the errors `entity validate` lists after the ones its own analysis found (`reported`): one error per
 * rejection, its message and a bullet per detail, so the reason is in the text and in `--json` alike.
 *
 * Some rules run in both, over the same YAML, in the same words. A text the analysis already reported for the same file
 * (or, where it names no file, for its entity) is not said again; a rejection with nothing left to add is dropped.
 */
export function rejectionIssues(rejections: readonly RunRejection[], reported: readonly AnalysisIssue[]): AnalysisIssue[] {
	const said = (file: string | null, text: string) =>
		reported.some((i) => i.message === text && (i.path === undefined || file === null || i.path === file));
	return rejections.flatMap((r) => {
		const details = (r.details ?? []).filter((d) => !said(r.file, d));
		if (said(r.file, r.message) || (details.length === 0 && (r.details ?? []).length > 0)) return [];
		return [
			{
				severity: 'error' as const,
				type: 'generation_refused',
				...(r.file === null ? {} : { path: r.file }),
				message: [r.message, ...details.map((d) => `  • ${d}`)].join('\n'),
			},
		];
	});
}

/** Print each rejection. */
export function printRejections(rejections: RunRejection[]): void {
	for (const r of rejections) {
		printError(r.file === null ? r.message : `${path.basename(r.file)} — ${r.message}`);
		for (const detail of r.details ?? []) {
			printError(`   • ${detail}`);
		}
	}
}

/**
 * The command stopped in its pre-flight: JSON mode gets
 * `{ command, stopped: 'pre-flight', totals, succeeded: [], failed }`; text mode
 * already printed the rejections, and is told that the project is as it was.
 * Returns the exit code, `1`.
 */
export function reportPreflightStop(command: string, rejections: RunRejection[]): 1 {
	if (isJsonMode()) {
		printJson({
			command,
			stopped: 'pre-flight',
			totals: { succeeded: 0, failed: rejections.length },
			succeeded: [],
			failed: rejections.map(rejectionEntry),
		});
	}
	printInfo('nothing was written.');
	return 1;
}
