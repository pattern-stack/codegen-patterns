/**
 * Template rendering tests for backend 404 semantics on :id routes
 * (task #19).
 *
 * With soft-delete enabled, BaseRepository.baseQuery() filters
 * `deletedAt IS NULL` — so `service.findById(id)` returns null for
 * soft-deleted rows. Previously the generated controller returned null
 * verbatim, yielding 200 null. That's convention-wrong; REST clients
 * expect 404.
 *
 * Fix: on every `:id` route, a missing row is a 404. The service throws it, with
 * one text for every operation (`BaseService.notFound`): its API reads (`get`,
 * `findByIdWithFields`) since LAYER-2, its update and delete since LAYER-3. The
 * controller makes one call and checks nothing.
 */

import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ejs from 'ejs';
import { buildBackendLocals } from '../../../templates/entity/new/backend/entity-locals.js';
import { withEntities } from './_entity-lookup';

const TEMPLATE_ROOT = resolve(
  import.meta.dir,
  '../../../templates/entity/new/backend',
);

function readTemplate(relPath: string): string {
  return readFileSync(resolve(TEMPLATE_ROOT, relPath), 'utf8');
}

function extractBody(source: string): string {
  const lines = source.split('\n');
  if (lines[0] !== '---') return source;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return source;
  return lines.slice(end + 1).join('\n');
}

function render(relPath: string, locals: Record<string, unknown>): string {
  return ejs.render(extractBody(readTemplate(relPath)), locals, { rmWhitespace: false });
}

const baseEntity = {
  entity: { name: 'contact', plural: 'contacts', pattern: 'Integrated' },
  fields: { email: { type: 'string', required: true } },
  relationships: {},
  behaviors: ['timestamps', 'soft_delete'],
};

// EAV stamps each value with the row's owner, so an EAV entity has a NOT NULL `user_id`.
const eavEntity = { ...baseEntity, eav: true, fields: { ...baseEntity.fields, user_id: { type: 'uuid', required: true } } };

describe('backend controller 404 semantics on :id routes', () => {
  it('neither the controller nor the service builds a 404: the text and the class are the base service\'s', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    expect(render('controller.ejs.t', locals)).not.toContain('NotFoundException');

    const service = render('service.ejs.t', locals);
    expect(service).not.toMatch(/NotFoundException|NotFoundError/);
    // The generated one only says what a row is called.
    expect(service).toContain("protected override readonly entityLabel = 'Contact';");
    expect(service.match(/not found/g)).toBeNull();
  });

  it('GET /:id returns Promise<Entity> — use case throws 404 when null (D2)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    // D3 + D2 combined: ParseUUIDPipe guards the id; find-by-id use case
    // calls the service, which throws not-found, so the controller body is a one-liner.
    // REL-2 (#587) adds the `?include=` parameter — VALIDATED on every read route
    // whether or not the entity exposes an allowlist (charter I6) — and widens the
    // return to the row plus any allowlisted relation. It is the query's one key (HTTP-1).
    expect(output).toMatch(
      /async getById\(\n\s*@Param\('id', ParseUUIDPipe\) id: string,\n\s*@Query\(new ZodValidationPipe\(includeQuerySchema\)\) \{ include \}: RuntimeIncludeQuery,\n\s*\): Promise<ContactApiResult> \{/,
    );
    // SHAPES-1: the HTTP default is the `detailed` shape (minus any hop to an `api: false` entity), widened by an
    // allowlisted include; with no allowlist any `?include=` is a 400 and nothing widens it.
    expect(output).toContain('withInclude(ContactShapes.http.detailed, this.resolveInclude(include, undefined)),');

    // And the nullable return type is gone from the :id signature.
    expect(output).not.toContain('Promise<Contact | null>');
  });

  it('PATCH /:id is one call, typed as the row', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    // ADR-043 §5: no header-threaded actor — use-case reads the principal from ALS.
    // A synced entity keeps its vendor columns back, so the row it answers is picked (HTTP-1).
    expect(output).toContain('return pickOutput(ContactOutputSchema, await this.updateUseCase.execute(id, dto));');
    // Signature returns the row, not the row | null.
    expect(output).toMatch(/async update\([\s\S]*?\): Promise<RuntimeOutputOf<Contact, ContactOutputDto>> \{/);
  });

  it('DELETE /:id is one call, void', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    // D3 adds ParseUUIDPipe to the @Param.
    // ADR-043 §5: delete signature carries only the id (no header actor).
    expect(output).toMatch(
      /async remove\([\s\S]*?@Param\('id', ParseUUIDPipe\) id: string[\s\S]*?\): Promise<void>/,
    );
    expect(output).toContain('return this.deleteUseCase.execute(id);');
  });

  it('EAV paired read /:id/with-fields also throws 404 on null — in the service (LAYER-2)', () => {
    const locals = buildBackendLocals(eavEntity, withEntities());
    const controller = render('controller.ejs.t', locals);
    const service = render('service.ejs.t', locals);

    // The controller makes one call; the service throws.
    expect(controller).toContain('return pickOutput(ContactOutputSchema, await this.findByIdWithFieldsUseCase.execute(id), { fields: true });');
    expect(controller).not.toContain('const entity = await this.findByIdWithFieldsUseCase');
    expect(service).toContain('if (!entity) throw this.notFound(id);');
    // Signature type widens to include the fields bag but drops | null.
    expect(controller).toMatch(/Promise<RuntimeOutputOf<Contact, ContactOutputDto> & \{ fields: globalThis\.Record<string, unknown> \}>/);
    expect(service).toMatch(/async findByIdWithFields\(\n\s*id: string,\n\s*\): Promise<Contact & \{ fields: globalThis\.Record<string, unknown> \}> \{/);
    expect(service).not.toContain('Promise<(Contact & { fields: globalThis.Record<string, unknown> }) | null>');
  });

  it('list route (no :id) returns a Page<T> envelope, not a bare array (no 404 logic)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    // pagination-by-default: @Get() returns Page<Contact>, binds the ListQuery,
    // and carries no 404 logic (an empty page is a valid result).
    expect(output).toMatch(/@Get\(\)\s+async getAll\(/);
    // SHAPES-1: the list's rows are the HTTP summary.
    expect(output).toContain('): Promise<RuntimePage<ContactApiSummary>> {');
    expect(output).toContain('read: withInclude(ContactShapes.http.summary, this.resolveInclude(query.include, undefined)),');
    expect(output).not.toContain('Promise<Contact[]>');
  });
});
