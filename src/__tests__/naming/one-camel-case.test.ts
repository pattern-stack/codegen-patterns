/**
 * NAME-1 §10: a name becomes camelCase in one place. A second rule prints `billingAddress2Id` where the table has
 * `billingAddress_2Id`, and the generated app cannot load.
 *
 * Scans `src/`, `runtime/` and `templates/` for the known spellings of a case conversion. Every site allowed is named
 * here with its exact count and why it is not a second rule for a name from an entity YAML. Its limit, stated: a regex
 * catches the known spellings only.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '../../..');
const SCAN_ROOTS = ['src', 'runtime', 'templates'];

const PATTERNS = {
	/** A separator followed by a captured letter: `/_([a-z])/`, `/[-_\s]+(\w)/`. */
	'separator-regex': /\/\^?(?:\[[^\]\n/]*_[^\]\n/]*\]|_)\+?\((?:\[a-z|\[A-Za-z|\\w|\.)[^)\n]*\)\//g,
	/** The same without a capture, or with the separator inside it: `/_[a-z]/g`, `/(_[a-z0-9])/g`. */
	'separator-pair': /\/\^?\(?(?:\[[_-]{1,2}\]|_)\+?(?:\[a-z|\[A-Za-z|\\w)[^)\n/]*\)?\/[a-z]*/g,
	/** Cutting a name at its separators, to put it back together. */
	'separator-split': /\.split\(\s*(?:'[_-]'|"[_-]"|\/\[[^\]\n/]*[_-][^\]\n/]*\]\+?\/|\/_\+?\/)/g,
	/** A function named for camel or pascal case. */
	'case-helper':
		/(?:\bfunction\s+\w*(?:camel|Camel|CAMEL|pascal|Pascal|PASCAL)\w*\s*[<(]|\b(?:const|let|var)\s+\w*(?:camel|Camel|CAMEL|pascal|Pascal|PASCAL)\w*\s*=\s*(?:function\b|(?:\([^()]*\)|\w+)\s*(?::\s*[\w.]+\s*)?=>))/g,
	/** A package's, or hygen's. */
	'case-package': /from\s+['"](?:change-case|camelcase|lodash[^'"]*|inflection)['"]|\bh\.changeCase\b|\bcamelize\(/g,
} as const;

type PatternId = keyof typeof PATTERNS;

interface Allowed {
	file: string;
	pattern: PatternId;
	count: number;
	why: string;
}

const ALLOWED: readonly Allowed[] = [
	{ file: 'src/config/file-naming.ts', pattern: 'separator-regex', count: 1, why: 'the rule' },
	{ file: 'src/config/file-naming.ts', pattern: 'case-helper', count: 2, why: 'the rule, and pascalCase over it' },
	{ file: 'runtime/camel-case.ts', pattern: 'separator-regex', count: 1, why: 'the rule, for the runtime' },
	{ file: 'runtime/camel-case.ts', pattern: 'case-helper', count: 1, why: 'the rule, for the runtime' },
	{
		file: 'templates/entity/new/backend/service.ejs.t',
		pattern: 'separator-regex',
		count: 1,
		why: 'printed into the app to convert sort_by; held to the rule by camel-case-rule.test.ts',
	},
	{ file: 'src/cli/shared/provider-module-generator.ts', pattern: 'case-helper', count: 1, why: 'a provider slug is kebab, never an entity name' },
	{ file: 'src/cli/shared/provider-module-generator.ts', pattern: 'separator-split', count: 1, why: 'a provider slug is kebab' },
	{ file: 'src/cli/shared/pattern-stack-integrations.ts', pattern: 'case-helper', count: 1, why: 'a provider slug is kebab' },
	{ file: 'src/cli/shared/job-emission-generator.ts', pattern: 'case-helper', count: 2, why: "a job type names only its own job's exports" },
	{ file: 'src/cli/shared/job-emission-generator.ts', pattern: 'separator-split', count: 1, why: "a job type names only its own job's exports" },
	{ file: 'src/cli/shared/orchestration-generator.ts', pattern: 'case-helper', count: 4, why: "a pattern file's own names" },
	{ file: 'runtime/http/hono.ts', pattern: 'separator-split', count: 1, why: "a command's name, cut into words for its title" },
];

function sourceFiles(dir: string): string[] {
	return readdirSync(dir)
		.sort()
		.flatMap((name) => {
			const full = join(dir, name);
			if (statSync(full).isDirectory()) return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(full);
			return /\.(ts|js|mjs|ejs\.t)$/.test(name) ? [full] : [];
		});
}

/** Blank out comment-only lines, so a docblock may quote a shape. */
function code(source: string): string {
	return source
		.split('\n')
		.map((line) => (/^\s*(\/\/|\*|\/\*|<%#)/.test(line) && !line.includes('<%=') && !line.includes('<%-') ? '' : line))
		.join('\n');
}

function scan(source: string): Partial<Record<PatternId, number>> {
	const out: Partial<Record<PatternId, number>> = {};
	const text = code(source);
	for (const [id, re] of Object.entries(PATTERNS) as [PatternId, RegExp][]) {
		const n = text.match(re)?.length ?? 0;
		if (n > 0) out[id] = n;
	}
	return out;
}

describe('one camelCase function', () => {
	const files = SCAN_ROOTS.flatMap((root) => sourceFiles(join(REPO_ROOT, root)));

	it('scans the trees (guards against an empty sweep)', () => {
		expect(files.length).toBeGreaterThan(300);
	});

	it('every case conversion in the generator, the runtime and the templates is named, with its exact count', () => {
		const found = files.flatMap((full) => {
			const file = relative(REPO_ROOT, full).split('\\').join('/');
			return Object.entries(scan(readFileSync(full, 'utf-8'))).map(([pattern, count]) => `${file} · ${pattern} · ${count}`);
		});
		const allowed = ALLOWED.map((a) => `${a.file} · ${a.pattern} · ${a.count}`);
		// A new line here is a second rule: call `camelCase` / `pascalCase` (`src/config/file-naming.ts`, or
		// `runtime/camel-case.ts` in the runtime) instead of adding it to the list.
		expect(found.sort()).toEqual(allowed.sort());
	});

	it.each([
		["name.replace(/_([a-z])/g, (_, c) => c.toUpperCase())", 'separator-regex'],
		["name.replace(/_([a-z0-9])/g, up)", 'separator-regex'],
		["name.replace(/[-_\\s]+([a-zA-Z0-9])/g, up)", 'separator-regex'],
		["name.replace(/_(\\w)/g, up)", 'separator-regex'],
		["name.replace(/_[a-z]/g, (m) => m[1].toUpperCase())", 'separator-pair'],
		["name.replace(/(_[a-z0-9])/g, up)", 'separator-pair'],
		["name.split('_').map(capitalize)", 'separator-split'],
		["name.split(/[-_]/).map(capitalize)", 'separator-split'],
		['function toCamelCase(input: string) {}', 'case-helper'],
		['const CAMEL = (s: string): string => s', 'case-helper'],
		['const camel = (s) => s', 'case-helper'],
		["import { camelCase } from 'change-case';", 'case-package'],
		['<%= h.changeCase.camel(name) %>', 'case-package'],
	] as const)('sees %s', (source, pattern) => {
		expect(scan(source)[pattern]).toBe(1);
	});

	it('does not read a value named for its case as a second rule', () => {
		expect(scan('const camelName = camelCase(name);\nconst camelFields = fields.map((f) => camelCase(f));')).toEqual({});
	});
});
