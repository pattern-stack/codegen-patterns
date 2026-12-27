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
import { rowFor } from '../../src/utils/keyed-row.js';
import { entityModuleNaming, relativeModuleDir } from './entity-naming.mjs';

/**
 * What the read routes return, by the entity's read surface (`EntityShapes.readSurface`). A family child reads flat
 * (S6), so its routes document its own output and it registers no shape bodies; every other entity's routes return
 * its HTTP summary and detailed bodies.
 */
const READ_BODIES = {
  flat: ({ outputDto }) => ({ summaryDto: outputDto, detailedDto: outputDto, openApiSchemas: [] }),
  shaped: ({ summaryDto, detailedDto, summarySchema, detailedSchema, shapesImport }) => ({
    summaryDto,
    detailedDto,
    openApiSchemas: [
      { kind: 'summary', dtoName: summaryDto, schemaName: summarySchema, importFile: shapesImport },
      { kind: 'detailed', dtoName: detailedDto, schemaName: detailedSchema, importFile: shapesImport },
    ],
  }),
};

/** `{ id: true, name: true }` */
function columnsLiteral(columns) {
  return `{ ${columns.map((c) => `${c}: true`).join(', ')} }`;
}

/** One read option: `{ columns: …, with: { … } }`, `{}` for none, or `true` (a whole related row) where allowed. */
function readOptionLiteral(columns, entries, { emptyAs = '{}', extras = null } = {}) {
  const parts = [];
  if (columns !== null) parts.push(`columns: ${columnsLiteral(columns)}`);
  if (extras !== null) parts.push(`extras: ${extras}`);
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
 * @param {string} args.outputSchema this entity's output schema (the shapes' HTTP bodies extend it)
 * @param {string | null} args.extrasConst the constant that reads this entity's custom fields (FIELDS-2), or null for none
 * @param {string} args.outputDto this entity's output DTO name (a family child's read routes document it)
 */
export function shapesLocals({ facts, entityName, entityBlock, modulesDir, entityLookup, outputSchema, extrasConst, outputDto }) {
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
    const file = rowFor('shapes file', { reference: naming.referenceFile, shapes: naming.shapesFile }, suffix);
    return `${relativeModuleDir(own.moduleDir, naming.moduleDir)}/${file.slice(naming.moduleDir.length + 1)}`;
  };

  // One row per hop kind (`ShapeHop.kind`): the file it imports from, the names it needs, and what it prints. A
  // reference nests the target's leaf; a part nests its `asPart` (the HTTP default its `http.asPart`, which drops the
  // part's own unexposed hops), as a list. `schema` / `example` are the HTTP body's.
  const HOP_ENTRIES = {
    reference: (target, hop, http) => ({
      file: 'reference',
      names: [`${target}Reference`, ...(http ? [`${target}ReferenceSchema`] : [])],
      expr: `${target}Reference`,
      schema: `${target}ReferenceSchema${hop.nullable ? '.nullable()' : ''}`,
      example: `exampleOf(${target}ReferenceSchema)`,
    }),
    part: (target, _hop, http) => ({
      file: 'shapes',
      names: [`${target}Shapes`, ...(http ? [`${target}AsPartSchema`] : [])],
      expr: http ? `${target}Shapes.http.asPart` : `${target}Shapes.asPart`,
      schema: `z.array(${target}AsPartSchema)`,
      example: `[exampleOf(${target}AsPartSchema)]`,
    }),
  };
  const entry = (hop, http) => {
    const row = rowFor('shape hop kind', HOP_ENTRIES, hop.kind)(entityClassName(hop.target), hop, http);
    const from = fileOf(hop.target, row.file);
    for (const n of row.names) addImport(from, n);
    return { key: hop.key, expr: row.expr, schema: row.schema, example: row.example };
  };
  const entries = (hops, http) => hops.filter((h) => !http || h.exposed).map((h) => entry(h, http));

  const summaryColumns = facts.summary.columns;

  const ownReference = fileOf(entityName, 'reference');
  addImport(ownReference, `${pascal}Reference`);
  const wholeExtras = facts.customFields.whole ? extrasConst : null;
  const summaryExtras = facts.customFields.summary ? extrasConst : null;
  if (wholeExtras !== null) addImport(`./${ownReference.split('/').pop().replace(/\.reference$/, '.field-values')}`, extrasConst);
  const print = (http) => {
    // Every column, or over a way in the ones its schema has (HTTP-1): `null` for an entity that keeps none back.
    const every = http ? facts.answerColumns : null;
    return {
      summary: readOptionLiteral(summaryColumns ?? every, entries(facts.summary.hops, http), { extras: summaryExtras }),
      detailed: readOptionLiteral(every, entries(facts.detailed.hops, http), { extras: wholeExtras }),
      // A part with nothing to nest is the whole row: `lineItems: true`.
      asPart: facts.asPart === null ? null : readOptionLiteral(every, entries(facts.asPart.hops, http), { emptyAs: 'true', extras: wholeExtras }),
    };
  };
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
    summary: schemaOf(summaryColumns === null ? null : [...summaryColumns, ...(summaryExtras === null ? [] : ['fields'])], facts.summary.hops),
    detailed: schemaOf(null, facts.detailed.hops),
    asPart: facts.asPart === null ? null : schemaOf(null, facts.asPart.hops),
  };

  const names = {
    summaryDto: `${pascal}SummaryDto`,
    detailedDto: `${pascal}DetailedDto`,
    summarySchema: `${pascal}SummarySchema`,
    detailedSchema: `${pascal}DetailedSchema`,
  };
  const readBodies = rowFor('read surface', READ_BODIES, facts.readSurface)({
    ...names,
    outputDto,
    shapesImport: fileOf(entityName, 'shapes'),
  });

  return {
    readBodies,
    referenceConst: `${pascal}Reference`,
    referenceSchema: `${pascal}ReferenceSchema`,
    shapesConst: `${pascal}Shapes`,
    referenceColumns: facts.reference.columns,
    referenceLiteral: `{ columns: ${columnsLiteral(facts.reference.columns)} }`,
    referenceColumnsLiteral: columnsLiteral(facts.reference.columns),
    referenceOrigin: facts.reference.origin,
    summaryOrigin: facts.summary.origin,
    summaryHasColumns: summaryColumns !== null,
    hidesColumns: facts.answerColumns !== null,
    hasWith: facts.detailed.hops.length > 0 || facts.summary.hops.length > 0,
    internal,
    http,
    schemas,
    // The shapes file imports `exampleOf` only when a composed example reads it (an unused import fails the gates).
    usesExampleOf: Object.values(schemas).some((sc) => sc?.example?.includes('exampleOf(')),
    ...names,
    asPartSchema: `${pascal}AsPartSchema`,
    imports: [...imports.entries()]
      .map(([from, names]) => ({ from, names: [...names].sort() })),
  };
}
