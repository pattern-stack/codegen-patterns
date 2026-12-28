/**
 * What each kind of sync problem is, and how loud (SYNC-1). One row per rule: every issue carries its row's `severity`,
 * so `entity new` and `codegen project sync` read the same answer.
 *
 * - `error` from the YAML stops `entity new` / `junction new` before anything is written; an error from either fails
 *   `codegen project sync --check`. A `warning` is printed and fails nothing.
 * - `on` is what the issue is about. An entity or a junction is the YAML's to answer; a table or the role, only a
 *   database's (`--database-url`).
 */

import type { SyncIssue, SyncRule } from './types.js';

export const SYNC_RULES: Readonly<Record<SyncRule, Pick<SyncIssue, 'severity' | 'on'>>> = {
	/** `api: false`: no way in over the network, so no way for a feed out. */
	no_network: { severity: 'error', on: 'entity' },
	/** `user_tracking`, its own or a followed row's: a feed's rule cannot say "this person's rows" yet. */
	user_rows: { severity: 'error', on: 'entity' },
	/** The target database is one Electric cannot follow. */
	database: { severity: 'error', on: 'entity' },
	/** Custom fields and no `timestamps`: a save of a field changes no column of the row, so the feed says nothing. */
	custom_fields_silent: { severity: 'error', on: 'entity' },
	/** One of the entities a junction joins is a live feed and the other isn't, so its links are not one. */
	junction_rows: { severity: 'warning', on: 'junction' },
	/** A link and an entity would have feeds of one name, and a browser asks for a feed by its name. */
	feed_name: { severity: 'error', on: 'junction' },
	/** The generated frontend reads it over REST, not as the feed it asked for (`./browser.ts`). */
	on_demand_in_browser: { severity: 'warning', on: 'entity' },
	/** Its rows follow another table's, and an on-demand client isn't told when that one leaves. */
	on_demand_follows: { severity: 'warning', on: 'entity' },
	role_missing: { severity: 'error', on: 'role' },
	role_login: { severity: 'error', on: 'role' },
	/** It has a password and still may not connect to this database. */
	role_connect: { severity: 'error', on: 'role' },
	role_replication: { severity: 'error', on: 'role' },
	/** It may read a table no feed reads: whoever holds its login reads what nothing meant to stream. */
	role_reads_more: { severity: 'error', on: 'role' },
	table_missing: { severity: 'error', on: 'table' },
	not_published: { severity: 'error', on: 'table' },
	replica_identity: { severity: 'error', on: 'table' },
	not_granted: { severity: 'error', on: 'table' },
	/** Every read of the feed filters on the tenant column. The generated table indexes it, so this database has drifted. */
	tenant_index: { severity: 'error', on: 'table' },
	/** Rows no feed reads leave the database, for whoever holds Electric's login. */
	published_unread: { severity: 'error', on: 'table' },
	/** An on-demand feed is asked for rows by a key. */
	foreign_key_index: { severity: 'warning', on: 'table' },
};

/** An issue of `rule`, with its row's severity and subject. */
export function syncIssue(rule: SyncRule, name: string, message: string): SyncIssue {
	const { severity, on } = SYNC_RULES[rule];
	return { rule, severity, on, name, message };
}

/** The issues of one severity: what generation stops on, or prints and goes past. */
export function syncIssuesOf(issues: readonly SyncIssue[], severity: SyncIssue['severity']): SyncIssue[] {
	return issues.filter((i) => i.severity === severity);
}

/** The one line every printer shows for an issue. */
export function syncIssueLine(issue: SyncIssue): string {
	return `${issue.on} ${issue.name}: ${issue.message}`;
}
