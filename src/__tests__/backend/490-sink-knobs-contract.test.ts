/**
 * #490 two-derivation contract test — the anti-drift lock.
 *
 * The integration write/projection surface is derived TWICE from the same raw
 * entity YAML, by two pieces of code that share no module:
 *   - buildIntegrationSurface()  (prompt-extension.js) → repo config
 *   - buildSinkInput()           (adapter-emission-generator.ts) → sink config
 *
 * This file locks that both derivations agree on ALL knobs from the spec
 * (Gate 2.5 corrected mechanism):
 *
 *   (a) exclude_fields: both derivations drop the SAME field from the WRITE
 *       surface (writeColumns / copyThroughFields). NOT from the find view.
 *   (b) The excluded field remains in projectionColumns/projectionFields
 *       (exclusion is write-surface only — the projection type is untouched).
 *   (c) #488's find VIEW KEEPS the excluded field as a bare passthrough
 *       (viewCopyThroughFields is unfiltered). Diff-soundness holds via the
 *       differ's `key in incoming` guard (deep-equal.differ.ts:159): the adapter
 *       never sources the excluded field → `incoming` lacks it → the
 *       existing-keys loop skips it → never compared, no spurious upsert.
 *   (d) integration.sink.delete: its default, its refusals and the sink's one body (SYNC-DELETE-1), per the spec's
 *       mapping table (the delete-agreement lock) — validated against the REAL
 *       buildSinkInput output, not an inline re-implementation.
 *
 * Uses a MULTI-WORD excluded field (`conversation_external_id`) so a
 * snake/camel normalization bug cannot silently pass (#487 lesson — single-word
 * fields mask it).
 *
 * Gate 2.5 correction (2026-06-06): the original §(c) asserted the find VIEW
 * OMITS the excluded field (spec §Find-side drop-from-view). That was wrong:
 * the projection type retains the field, so omitting it from the view is a
 * compile error (`view: Canonical = {...}` missing a required member). The
 * corrected mechanism is write-surface-only exclusion + differ guard soundness.
 * §(c) is now inverted: view KEEPS the field.
 */

import { EntityDefinitionSchema } from '../../schema/entity-definition.schema';
import { describe, it, expect } from 'bun:test';
import {
  buildIntegrationSurface,
} from '../../../templates/entity/new/backend/entity-locals.js';
import {
  buildSinkInput,
} from '../../cli/shared/adapter-emission-generator';
import { generateSinkBase } from '../../cli/shared/sink-emission-generator';

// ============================================================================
// Shared fixtures
// ============================================================================

/** processedFields for a message entity with conversation_external_id included
 *  (pre-filter; buildIntegrationSurface applies the exclude filter internally). */
const processedFields = [
  { name: 'body', camelName: 'body', tsType: 'string', nullable: false },
  // multi-word — critical for catching snake/camel normalization bugs
  {
    name: 'conversation_external_id',
    camelName: 'conversationExternalId',
    tsType: 'string',
    nullable: true,
  },
  { name: 'title', camelName: 'title', tsType: 'string', nullable: true },
];

const belongsTo: object[] = [];
const sinkPolicyExclude = { exclude_fields: ['conversation_external_id'] };

/** Entity definition shape consumed by buildSinkInput. */
const messageDef = {
  entity: {
    name: 'message',
    surface: 'messaging',
    pattern: 'Integrated',
    plural: 'messages',
  },
  fields: {
    body: { type: 'string' },
    conversation_external_id: { type: 'string', nullable: true },
    title: { type: 'string', nullable: true },
  },
  integration: {
    sink: {
      exclude_fields: ['conversation_external_id'],
    },
  },
};

/** Extract the defaultMessageToCanonicalView (or any entity's) view function body from
 *  the @generated base file. The view lives in the standalone default function
 *  `default<E>ToCanonicalView` — not in `findByExternalId`, which just calls
 *  `this.toCanonicalView(row)`.
 */
function findBody(out: string): string {
  // #491 Shape C: the view is in the standalone function `function default<E>ToCanonicalView`.
  const viewFnMarker = 'ToCanonicalView(';
  const fnStart = out.indexOf(viewFnMarker);
  // Find the function's closing `}` at top-level indentation.
  const bodyStart = out.indexOf('{', fnStart);
  // Walk from bodyStart to find the matching closing brace.
  let depth = 0;
  let i = bodyStart;
  while (i < out.length) {
    if (out[i] === '{') depth++;
    else if (out[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  return out.slice(bodyStart, i + 1);
}

// ============================================================================
// (a) Both derivations drop the excluded field from the WRITE surface
// ============================================================================

describe('#490 contract (a): both derivations exclude conversationExternalId from write surface', () => {
  // Repo derivation via buildIntegrationSurface
  const surface = buildIntegrationSurface(
    'Integrated',
    processedFields,
    belongsTo,
    false,
    false,
    false,
    sinkPolicyExclude,
  ) as {
    integrationConfig: { writeColumns: string[] };
    writeFields: { camelName: string }[];
  };

  it('buildIntegrationSurface().integrationConfig.writeColumns excludes conversationExternalId', () => {
    expect(surface.integrationConfig.writeColumns).not.toContain('conversationExternalId');
  });

  it('buildIntegrationSurface().writeFields excludes conversationExternalId', () => {
    const names = surface.writeFields.map((f: { camelName: string }) => f.camelName);
    expect(names).not.toContain('conversationExternalId');
  });

  it('buildIntegrationSurface().writeColumns retains the non-excluded fields', () => {
    expect(surface.integrationConfig.writeColumns).toContain('body');
    expect(surface.integrationConfig.writeColumns).toContain('title');
  });

  // Sink derivation via the real buildSinkInput
  const sinkInput = buildSinkInput(
    messageDef as Parameters<typeof buildSinkInput>[0],
    'messaging',
    'slack',
    '../messaging/message.repository',
  );

  it('buildSinkInput().copyThroughFields excludes conversationExternalId (write surface)', () => {
    const names = sinkInput.copyThroughFields.map((f) => f.camelName);
    expect(names).not.toContain('conversationExternalId');
  });

  it('buildSinkInput().copyThroughFields retains the non-excluded fields', () => {
    const names = sinkInput.copyThroughFields.map((f) => f.camelName);
    expect(names).toContain('body');
    expect(names).toContain('title');
  });

  // Emitted write object (now in defaultMessageBuildWrite standalone function) must not
  // include the excluded field. #491: no more `const write: ...` in a single-method body;
  // the write body is inside the `defaultMessageBuildWrite` function in the @generated base.
  const sinkOut = generateSinkBase(sinkInput);

  it('emitted write function does not enumerate conversationExternalId', () => {
    // Extract defaultMessageBuildWrite function body (up to the next export function).
    const buildWriteStart = sinkOut.indexOf('export function defaultMessageBuildWrite(');
    const nextFn = sinkOut.indexOf('\nexport function', buildWriteStart + 1);
    const writeBlock = sinkOut.slice(buildWriteStart, nextFn === -1 ? undefined : nextFn);
    expect(writeBlock).not.toContain('conversationExternalId');
  });

  it('emitted write function enumerates the non-excluded fields (body, title)', () => {
    const buildWriteStart = sinkOut.indexOf('export function defaultMessageBuildWrite(');
    const nextFn = sinkOut.indexOf('\nexport function', buildWriteStart + 1);
    const writeBlock = sinkOut.slice(buildWriteStart, nextFn === -1 ? undefined : nextFn);
    expect(writeBlock).toContain('body: record.body,');
    expect(writeBlock).toContain('title: record.title,');
  });
});

// ============================================================================
// (b) Excluded field remains in projectionColumns/projectionFields
// ============================================================================

describe('#490 contract (b): excluded field stays in projectionColumns/projectionFields', () => {
  const surface = buildIntegrationSurface(
    'Integrated',
    processedFields,
    belongsTo,
    false,
    false,
    false,
    sinkPolicyExclude,
  ) as {
    integrationConfig: { projectionColumns: string[] };
    projectionFields: { camelName: string }[];
  };

  it('projectionColumns retains conversationExternalId (write-surface-only exclusion)', () => {
    expect(surface.integrationConfig.projectionColumns).toContain('conversationExternalId');
  });

  it('projectionFields retains conversationExternalId', () => {
    const names = surface.projectionFields.map((f: { camelName: string }) => f.camelName);
    expect(names).toContain('conversationExternalId');
  });

  it('projectionColumns also retains the non-excluded fields', () => {
    expect(surface.integrationConfig.projectionColumns).toContain('body');
    expect(surface.integrationConfig.projectionColumns).toContain('title');
  });
});

// ============================================================================
// (c) #488 find VIEW KEEPS the excluded field as a bare passthrough
//
// Gate 2.5 correction (2026-06-06): the find view uses viewCopyThroughFields
// (unfiltered). The excluded field stays in the view so the canonical type
// (= projection type, which retains the column) is satisfied. Diff-soundness
// holds via deep-equal.differ.ts:159 `key in incoming`: the adapter never
// sources the excluded field → incoming lacks it → never compared.
// ============================================================================

describe('#490 contract (c): find VIEW KEEPS excluded conversationExternalId as bare passthrough', () => {
  // Use the real buildSinkInput output — viewCopyThroughFields is unfiltered.
  const sinkInput = buildSinkInput(
    messageDef as Parameters<typeof buildSinkInput>[0],
    'messaging',
    'slack',
    '../messaging/message.repository',
  );

  it('buildSinkInput().viewCopyThroughFields includes conversationExternalId (unfiltered)', () => {
    const names = (sinkInput.viewCopyThroughFields ?? []).map((f) => f.camelName);
    expect(names).toContain('conversationExternalId');
  });

  const sinkOut = generateSinkBase(sinkInput);

  it('find view ENUMERATES conversationExternalId: row.conversationExternalId (bare passthrough)', () => {
    expect(findBody(sinkOut)).toContain('conversationExternalId: row.conversationExternalId,');
  });

  it('find view also enumerates the non-excluded fields', () => {
    expect(findBody(sinkOut)).toContain('body: row.body,');
    expect(findBody(sinkOut)).toContain('title: row.title,');
  });

  it('find view has id and externalId (always present)', () => {
    expect(findBody(sinkOut)).toContain('id: row.id,');
    expect(findBody(sinkOut)).toContain('externalId: row.externalId,');
  });
});

// ============================================================================
// (d) `integration.sink.delete` (SYNC-DELETE-1): its default and the one delete body of the sink. Its refusals are asked
//     over the whole set (`parser/validate-sync-deletes.test.ts`).
// ============================================================================

describe('integration.sink.delete', () => {
  const surfaceFor = (written: string | undefined, softDelete: boolean) =>
    buildIntegrationSurface('Integrated', processedFields, belongsTo, true, false, softDelete, written ? { delete: written } : null) as {
      integrationConfig: { delete: string };
    };

  it("defaults to 'soft' with soft_delete and 'hard' without", () => {
    expect(surfaceFor(undefined, true).integrationConfig.delete).toBe('soft');
    expect(surfaceFor(undefined, false).integrationConfig.delete).toBe('hard');
  });

  it('a written value is the config', () => {
    expect(surfaceFor('tombstone', true).integrationConfig.delete).toBe('tombstone');
    expect(surfaceFor('noop', false).integrationConfig.delete).toBe('noop');
  });

  const parsed = (written: string, behaviors: string[]) =>
    EntityDefinitionSchema.safeParse({
      entity: { name: 'parcel', plural: 'parcels', pattern: 'Integrated' },
      behaviors,
      fields: { title: { type: 'string' } },
      integration: { sink: { delete: written } },
    });
  it("allows 'tombstone' and 'noop' with and without", () => {
    for (const written of ['tombstone', 'noop']) {
      expect(parsed(written, []).success).toBe(true);
      expect(parsed(written, ['soft_delete']).success).toBe(true);
    }
  });

  it('the sink always asks the repository, and names an override of the old method', () => {
    const sinkOut = generateSinkBase(
      buildSinkInput(
        { ...messageDef, integration: { sink: { delete: 'noop' } } } as Parameters<typeof buildSinkInput>[0],
        'messaging', 'slack', '../messaging/message.repository',
      ),
    );
    expect(sinkOut).toContain('return this.repo.deleteByExternalId(externalId, this.provider, tx);');
    expect(sinkOut).toContain('declare readonly softDeleteByExternalId?: never;');
  });
});

// ============================================================================
// buildIntegrationSurface: exclusion scope fence
// ============================================================================

describe('#490 buildIntegrationSurface: exclusion scope fence (write-only)', () => {
  const surface = buildIntegrationSurface(
    'Integrated',
    processedFields,
    belongsTo,
    true,   // hasTimestamps
    false,
    false,
    sinkPolicyExclude,
  ) as {
    integrationConfig: { writeColumns: string[]; projectionColumns: string[]; delete: string };
    writeFields: { camelName: string }[];
    projectionFields: { camelName: string }[];
  };

  it('writeColumns does not contain conversationExternalId (excluded from write)', () => {
    expect(surface.integrationConfig.writeColumns).not.toContain('conversationExternalId');
  });

  it('projectionColumns DOES contain conversationExternalId (not touched by exclusion)', () => {
    expect(surface.integrationConfig.projectionColumns).toContain('conversationExternalId');
  });

  it('projectionColumns DOES contain timestamps (hasTimestamps: true, unaffected)', () => {
    expect(surface.integrationConfig.projectionColumns).toContain('createdAt');
    expect(surface.integrationConfig.projectionColumns).toContain('updatedAt');
  });

  it('projectionFields DOES contain conversationExternalId', () => {
    const names = surface.projectionFields.map((f: { camelName: string }) => f.camelName);
    expect(names).toContain('conversationExternalId');
  });

  it('delete is the default when the knob is absent', () => {
    expect(surface.integrationConfig.delete).toBe('hard');
  });
});
