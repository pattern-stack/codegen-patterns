/**
 * The API document's tags and their groups (OPENAPI-GROUPS). The generator writes the facts to
 * `<generated>/openapi-groups.ts`; `withTagGroups` puts them into a finished document. No framework import.
 */

export interface OpenApiTag {
  name: string;
  description?: string;
}

export interface OpenApiTagGroup {
  name: string;
  tags: string[];
}

export interface OpenApiGroups {
  tags: OpenApiTag[];
  groups: OpenApiTagGroup[];
}

/** Where what belongs to no group goes, and what an operation with no tag is given. */
export const OTHER_GROUP = 'Other';

const OPERATION_KEYS: ReadonlySet<string> = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

/**
 * A new document with `tags`, `x-tagGroups` and a tag on every operation; `document` is left as it is. Only a tag some
 * operation carries is listed, each in exactly one group. A hand-written route's operation the generator knows nothing
 * of (a tag in no group, or no tag) lands in `Other`, last.
 */
export function withTagGroups<D extends object>(document: D, facts: OpenApiGroups): D {
  const source = document as D & { paths?: object; tags?: readonly OpenApiTag[] };
  const used = new Set<string>();
  const paths = Object.fromEntries(
    Object.entries(source.paths ?? {}).map(([path, item]) => [
      path,
      Object.fromEntries(
        Object.entries(item as object).map(([key, value]) => {
          if (!OPERATION_KEYS.has(key)) return [key, value];
          const operation = value as { tags?: string[] };
          const tags = operation.tags?.length ? operation.tags : [OTHER_GROUP];
          for (const tag of tags) used.add(tag);
          return [key, { ...operation, tags }];
        }),
      ),
    ]),
  );

  const grouped = new Set(facts.groups.flatMap((group) => group.tags));
  const foreign = [...used].filter((tag) => !grouped.has(tag)).sort((a, b) => a.localeCompare(b));
  const listed = facts.groups.map((group) => ({ name: group.name, tags: group.tags.filter((tag) => used.has(tag)) }));
  if (foreign.length > 0) {
    const other = listed.find((group) => group.name === OTHER_GROUP);
    if (other) other.tags = [...other.tags, ...foreign];
    else listed.push({ name: OTHER_GROUP, tags: foreign });
  }
  const groups = listed.filter((group) => group.tags.length > 0);

  // Key by key: what the document's own entry for a tag says wins, and what it leaves out comes from the generated one.
  const known = new Map(facts.tags.map((tag) => [tag.name, tag]));
  for (const tag of source.tags ?? []) known.set(tag.name, { ...known.get(tag.name), ...tag });
  const tags = groups.flatMap((group) => group.tags).map((name) => known.get(name) ?? { name });

  return { ...document, paths, tags, 'x-tagGroups': groups };
}
