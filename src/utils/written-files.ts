/**
 * What the running command has written (GIT-1). Every write codegen makes into a project goes through here, so what it
 * remembers is what it wrote, fingerprinted from the content it wrote and not from what is on disk later. Nothing is
 * kept until a command opens the ledger. A test holds the write sites to these functions.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** What a removed file is remembered as. */
export const DELETED = 'deleted';

let ledger: Map<string, string> | null = null;

export const contentHash = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex');

/** A file's content as the record keeps it. Null for what can't be read, which never matches. */
export function fingerprint(file: string): string | null {
	try {
		return contentHash(fs.readFileSync(file));
	} catch (err: unknown) {
		return (err as NodeJS.ErrnoException).code === 'ENOENT' ? DELETED : null;
	}
}

/** Start keeping what is written: absolute path → fingerprint. */
export function openLedger(): ReadonlyMap<string, string> {
	ledger = new Map();
	return ledger;
}

export function closeLedger(): void {
	ledger = null;
}

export const ledgerOpen = (): boolean => ledger !== null;

/** For a write made some other way (hygen, an append): the file as it is now. */
export function noteWritten(file: string): void {
	if (ledger === null) return;
	const hash = fingerprint(file);
	if (hash !== null) ledger.set(path.resolve(file), hash);
}

export function writeRecorded(file: string, content: string | Uint8Array, encoding: 'utf-8' | 'utf8' = 'utf8'): void {
	fs.writeFileSync(file, content, encoding);
	ledger?.set(path.resolve(file), contentHash(content));
}

export function copyRecorded(from: string, to: string): void {
	fs.copyFileSync(from, to);
	// From the source: what somebody saves over the copy is theirs.
	const hash = fingerprint(from);
	if (hash !== null) ledger?.set(path.resolve(to), hash);
}

export function removeRecorded(file: string, options?: fs.RmOptions): void {
	fs.rmSync(file, options);
	ledger?.set(path.resolve(file), DELETED);
}
