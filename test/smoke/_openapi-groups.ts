/**
 * What a served OpenAPI document holds to (OPENAPI-GROUPS): every operation has a tag, every tag is in exactly one
 * group, no group is empty, and the fixture's tags are in the groups named for them.
 */
export function openApiGroupProblems(document: unknown, expected: Record<string, readonly string[]>): string[] {
	const doc = document as {
		paths?: Record<string, Record<string, { tags?: string[] }>>;
		tags?: { name: string }[];
		'x-tagGroups'?: { name: string; tags: string[] }[];
	};
	const groups = doc['x-tagGroups'] ?? [];
	const grouped = groups.flatMap((g) => g.tags);
	const carried = new Set<string>();
	const problems: string[] = [];
	for (const [path, item] of Object.entries(doc.paths ?? {})) {
		for (const [method, operation] of Object.entries(item)) {
			if (method === 'parameters') continue;
			if (!operation.tags?.length) problems.push(`${method.toUpperCase()} ${path} has no tag`);
			for (const tag of operation.tags ?? []) carried.add(tag);
		}
	}
	for (const tag of carried) {
		const times = grouped.filter((t) => t === tag).length;
		if (times !== 1) problems.push(`tag '${tag}' is in ${times} groups`);
	}
	for (const tag of grouped) if (!carried.has(tag)) problems.push(`tag '${tag}' is grouped but no operation carries it`);
	for (const group of groups) if (group.tags.length === 0) problems.push(`group '${group.name}' is empty`);
	const listed = (doc.tags ?? []).map((t) => t.name);
	if (JSON.stringify(listed) !== JSON.stringify(grouped)) problems.push(`tags [${listed.join(', ')}] are not the grouped ones`);
	for (const [name, tags] of Object.entries(expected)) {
		const found = groups.find((g) => g.name === name)?.tags ?? [];
		for (const tag of tags) if (!found.includes(tag)) problems.push(`group '${name}' has no tag '${tag}': [${found.join(', ')}]`);
	}
	return problems;
}
