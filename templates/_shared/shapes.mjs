/**
 * SHAPES-1 (ADR-048 §3): the printed form of an entity's shapes. The facts are `deriveEntityShapes`'s
 * (`src/derived/shapes/`); this file only turns them into the `{ columns, with }` literals and the imports the two
 * emitted files carry:
 *
 *   <entity>.reference.ts   a LEAF: the reference read option and its output schema, importing only its own DTO
 *   <entity>.shapes.ts      reference / summary / detailed / asPart, and the HTTP defaults under `http`
 *
 * A shapes file imports other entities' reference leaves and its parts' shapes files, never anything that imports it
 * back: references import nothing, and parts have no cycle (P3).
 */

import { entityClassName } from '../../src/derived/api/names.js';
import { entityModuleNaming, relativeModuleDir } from './entity-naming.mjs';

/** `{ id: true, name: true }` */
function columnsLiteral(columns) {
  return `{ ${columns.map((c) => `${c}: true`).join(', ')} }`;
}

/** One read option: `{ columns: …, with: { … } }`, `{}` for none, or `true` (a whole related row) where allowed. */
function readOptionLiteral(columns, entries, { emptyAs = '{}' } = {}) {
  const parts = [];
  if (columns !== null) parts.push(`columns: ${columnsLiteral(columns)}`);
  if (entries.length > 0) parts.push(`with: { ${entries.map((e) => `${e.key}: ${e.expr}`).join(', ')} }`);
  return parts.length === 0 ? emptyAs : `{ ${parts.join(', ')} }`;
}

/**
 * The locals the reference and shapes templates print.
 *
 * @param {object} args
 * @param {import('../../src/derived/shapes/index.js').EntityShapes} args.facts
 * @param {string} args.entityName
 * @param {object} args.entityBlock this entity's `entity:` block
 * @param {string} args.modulesDir
 * @param {(name: string) => object | null} args.entityLookup the cross-entity `entity:` block lookup
 * @param {boolean} args.hasTimestamps a declared summary carries `createdAt`, the list's paging key
 */
export function shapesLocals({ facts, entityName, entityBlock, modulesDir, entityLookup, hasTimestamps, outputSchema }) {
  const own = entityModuleNaming(entityBlock, modulesDir);
  const pascal = entityClassName(entityName);
  const imports = new Map(); // from → Set(names)
  const addImport = (from, name) => {
    if (!imports.has(from)) imports.set(from, new Set());
    imports.get(from).add(name);
  };
  // `suffix` is `reference` or `shapes`: the module-tree file (`referenceFile` / `shapesFile`), imported relatively.
  const fileOf = (target, suffix) => {
    const block = target === entityName ? entityBlock : entityLookup?.(target);
    if (!block) throw new Error(`[codegen] '${entityName}': a shape reaches '${target}', which has no entity YAML in the set.`);
    const naming = entityModuleNaming(block, modulesDir);
    const file = suffix === 'reference' ? naming.referenceFile : naming.shapesFile;
    return `${relativeModuleDir(own.moduleDir, naming.moduleDir)}/${file.slice(naming.moduleDir.length + 1)}`;
  };

  // Each hop as an expression, and the import it needs. A part nests its `asPart`; the HTTP default nests its
  // `http.asPart`, which drops the part's own unexposed hops in turn.
  // `schema` / `example` are the HTTP body's (`http` only): a reference's schema from its leaf, a part's `asPart`
  // schema from its shapes file, as a list.
  const entry = (hop, http) => {
    const target = entityClassName(hop.target);
    if (hop.kind === 'reference') {
      const from = fileOf(hop.target, 'reference');
      addImport(from, `${target}Reference`);
      if (http) addImport(from, `${target}ReferenceSchema`);
      return {
        key: hop.key,
        expr: `${target}Reference`,
        schema: `${target}ReferenceSchema${hop.nullable ? '.nullable()' : ''}`,
        example: `exampleOf(${target}ReferenceSchema)`,
      };
    }
    const from = fileOf(hop.target, 'shapes');
    addImport(from, `${target}Shapes`);
    if (http) addImport(from, `${target}AsPartSchema`);
    return {
      key: hop.key,
      expr: http ? `${target}Shapes.http.asPart` : `${target}Shapes.asPart`,
      schema: `z.array(${target}AsPartSchema)`,
      example: `[exampleOf(${target}AsPartSchema)]`,
    };
  };
  const entries = (hops, http) => hops.filter((h) => !http || h.exposed).map((h) => entry(h, http));

  const summaryColumns =
    facts.summary.columns === null
      ? null
      : hasTimestamps && !facts.summary.columns.includes('createdAt')
        ? [...facts.summary.columns, 'createdAt']
        : facts.summary.columns;

  const ownReference = fileOf(entityName, 'reference');
  addImport(ownReference, `${pascal}Reference`);
  const print = (http) => ({
    summary: readOptionLiteral(summaryColumns, entries(facts.summary.hops, http)),
    detailed: readOptionLiteral(null, entries(facts.detailed.hops, http)),
    // A part with nothing to nest is the whole row: `lineItems: true`.
    asPart: facts.asPart === null ? null : readOptionLiteral(null, entries(facts.asPart.hops, http), { emptyAs: 'true' }),
  });
  const internal = print(false);
  const http = print(true);

  // The HTTP bodies: the output schema, narrowed by a declared column list, extended by each exposed hop.
  const schemaOf = (columns, hops) => {
    const es = entries(hops, true);
    const base = columns === null ? outputSchema : `${outputSchema}.pick(${columnsLiteral(columns)})`;
    const baseExample = columns === null ? `exampleOf(${outputSchema})` : `examplePick(${outputSchema}, [${columns.map((c) => `'${c}'`).join(', ')}])`;
    if (es.length === 0 && columns === null) return { expr: outputSchema, example: null };
    const ext = es.length === 0 ? '' : `.extend({ ${es.map((e) => `${e.key}: ${e.schema}`).join(', ')} })`;
    const example = `{ ...${baseExample}${es.map((e) => `, ${e.key}: ${e.example}`).join('')} }`;
    return { expr: `${base}${ext}`, example };
  };
  const schemas = {
    summary: schemaOf(summaryColumns, facts.summary.hops),
    detailed: schemaOf(null, facts.detailed.hops),
    asPart: facts.asPart === null ? null : schemaOf(null, facts.asPart.hops),
  };

  return {
    referenceConst: `${pascal}Reference`,
    referenceSchema: `${pascal}ReferenceSchema`,
    shapesConst: `${pascal}Shapes`,
    referenceColumns: facts.reference.columns,
    referenceLiteral: `{ columns: ${columnsLiteral(facts.reference.columns)} }`,
    referenceColumnsLiteral: columnsLiteral(facts.reference.columns),
    referenceOrigin: facts.reference.origin,
    summaryOrigin: facts.summary.origin,
    summaryHasColumns: summaryColumns !== null,
    hasWith: facts.detailed.hops.length > 0 || facts.summary.hops.length > 0,
    internal,
    http,
    schemas,
    // The shapes file imports `exampleOf` only when a composed example reads it (an unused import fails the gates).
    usesExampleOf: Object.values(schemas).some((sc) => sc?.example?.includes('exampleOf(')),
    summarySchema: `${pascal}SummarySchema`,
    detailedSchema: `${pascal}DetailedSchema`,
    asPartSchema: `${pascal}AsPartSchema`,
    summaryDto: `${pascal}SummaryDto`,
    detailedDto: `${pascal}DetailedDto`,
    imports: [...imports.entries()]
      .map(([from, names]) => ({ from, names: [...names].sort() })),
  };
}
