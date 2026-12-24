/**
 * Template rendering tests for backend write use-case + controller/module
 * emission (create, update, delete).
 *
 * Verifies:
 * - prompt-extension exposes class names + output paths for the three write use cases
 * - The three use-case templates render with the expected class shape and body
 * - The controller template wires POST/PATCH/DELETE routes and the right imports
 * - The module template registers the new providers
 * - `generate.writes: false` suppresses emission (paths null, controller is writes-free)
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

/** Strip Hygen front-matter so EJS sees only the body. */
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
  return ejs.render(extractBody(readTemplate(relPath)), locals, {
    rmWhitespace: false,
  });
}

const baseEntity = {
  entity: {
    name: 'contact',
    plural: 'contacts',
    pattern: 'Integrated',
  },
  fields: {
    email: { type: 'string', required: true },
  },
  relationships: {},
  behaviors: ['timestamps'],
};

describe('backend write templates — prompt-extension wiring', () => {
  it('exposes create/update/delete use-case class names by default', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());

    expect(locals.classNames.createUseCase).toBe('CreateContactUseCase');
    expect(locals.classNames.updateUseCase).toBe('UpdateContactUseCase');
    expect(locals.classNames.deleteUseCase).toBe('DeleteContactUseCase');
  });

  it('exposes create/update/delete use-case output paths by default', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());

    expect(locals.outputPaths.createUseCase).toBe(
      'src/modules/contacts/use-cases/create-contact.use-case.ts',
    );
    expect(locals.outputPaths.updateUseCase).toBe(
      'src/modules/contacts/use-cases/update-contact.use-case.ts',
    );
    expect(locals.outputPaths.deleteUseCase).toBe(
      'src/modules/contacts/use-cases/delete-contact.use-case.ts',
    );
    expect(locals.apiSurface.useCases.map((u: { kind: string }) => u.kind)).toEqual(
      expect.arrayContaining(['create', 'update', 'delete']),
    );
  });

  it('nulls write use-case output paths when generate.writes is false', () => {
    const def = { ...baseEntity, generate: { writes: false } };
    const locals = buildBackendLocals(def, withEntities());

    expect(locals.apiSurface.useCases.some((u: { kind: string }) => u.kind === 'create')).toBe(false);
    expect(locals.outputPaths.createUseCase).toBeNull();
    expect(locals.outputPaths.updateUseCase).toBeNull();
    expect(locals.outputPaths.deleteUseCase).toBeNull();
    // Class names remain so read-side templates don't need to guard on them.
    expect(locals.classNames.createUseCase).toBe('CreateContactUseCase');
  });
});

describe('backend write templates — use-case rendering', () => {
  it('create.ejs.t emits a Create<Entity>UseCase with one-line service delegate', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('use-cases/create.ejs.t', locals);

    expect(output).toContain('export class CreateContactUseCase');
    expect(output).toContain(
      "import { ContactService } from '../contact.service';",
    );
    expect(output).toContain(
      "import type { CreateContactDto } from '../dto/create-contact.dto';",
    );
    // ADR-043 §5: the actor comes from the ambient RequesterContext (ALS), not a
    // self-asserted opts.actor — the use-case takes only the dto.
    expect(output).toContain('dto: CreateContactDto,');
    expect(output).not.toContain('actor?:');
    expect(output).toContain('): Promise<Contact> {');
    expect(output).toContain('return this.service.create(dto);');
  });

  it('update.ejs.t emits an Update<Entity>UseCase with one-line service delegate', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('use-cases/update.ejs.t', locals);

    expect(output).toContain('export class UpdateContactUseCase');
    expect(output).toContain(
      "import type { UpdateContactDto } from '../dto/update-contact.dto';",
    );
    // ADR-043 §5: actor from ALS, not opts.actor.
    expect(output).toContain('id: string,');
    expect(output).toContain('dto: UpdateContactDto,');
    expect(output).not.toContain('actor?:');
    // A missing row is the service's not-found (LAYER-3), so there is no null to return.
    expect(output).toContain('): Promise<Contact> {');
    expect(output).toContain('return this.service.update(id, dto);');
  });

  it('delete.ejs.t emits a Delete<Entity>UseCase returning void', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('use-cases/delete.ejs.t', locals);

    expect(output).toContain('export class DeleteContactUseCase');
    // ADR-043 §5: actor from ALS, not opts.actor.
    expect(output).toContain('id: string,');
    expect(output).not.toContain('actor?:');
    expect(output).toContain('): Promise<void> {');
    expect(output).toContain('return this.service.delete(id);');
  });
});

describe('backend write templates — controller rendering', () => {
  it('wires POST/PATCH/DELETE routes and imports write use cases by default', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('controller.ejs.t', locals);

    // Imports
    expect(output).toContain('Post');
    expect(output).toContain('Patch');
    expect(output).toContain('Delete');
    expect(output).toContain('Body');
    expect(output).toContain(
      "import { CreateContactUseCase } from './use-cases/create-contact.use-case';",
    );
    expect(output).toContain(
      "import { UpdateContactUseCase } from './use-cases/update-contact.use-case';",
    );
    expect(output).toContain(
      "import { DeleteContactUseCase } from './use-cases/delete-contact.use-case';",
    );
    expect(output).toContain(
      "import { CreateContactSchema } from './dto/create-contact.dto';",
    );
    expect(output).toContain(
      "import type { CreateContactDto } from './dto/create-contact.dto';",
    );
    expect(output).toContain(
      "import { UpdateContactSchema } from './dto/update-contact.dto';",
    );
    expect(output).toContain(
      "import type { UpdateContactDto } from './dto/update-contact.dto';",
    );
    expect(output).toContain(
      "import { ZodValidationPipe } from '@shared/pipes/zod-validation.pipe';",
    );

    // Constructor injections
    expect(output).toContain(
      'private readonly createUseCase: CreateContactUseCase,',
    );
    expect(output).toContain(
      'private readonly updateUseCase: UpdateContactUseCase,',
    );
    expect(output).toContain(
      'private readonly deleteUseCase: DeleteContactUseCase,',
    );

    // Routes
    expect(output).toContain('@Post()');
    expect(output).toContain(
      '@Body(new ZodValidationPipe(CreateContactSchema)) dto: CreateContactDto',
    );
    expect(output).toContain(
      '@Body(new ZodValidationPipe(UpdateContactSchema)) dto: UpdateContactDto',
    );
    // ADR-043 §5: no self-asserted header actor — the use-case reads the
    // principal from the ambient RequesterContext (ALS).
    expect(output).not.toContain("@Headers('x-tenant-id')");
    expect(output).not.toContain("@Headers('x-user-id')");
    expect(output).not.toContain('actor:');
    expect(output).toContain('return pickOutput(ContactOutputSchema, await this.createUseCase.execute(dto));');
    expect(output).toContain("@Patch(':id')");
    expect(output).toContain('return pickOutput(ContactOutputSchema, await this.updateUseCase.execute(id, dto));');
    // One call: the not-found is the service's (LAYER-3).
    expect(output).not.toContain('NotFoundException');
    expect(output).toContain("@Delete(':id')");
    expect(output).toContain('return this.deleteUseCase.execute(id);');

    // No TODO hand-writing scaffolding left behind
    expect(output).not.toContain('TODO: Add write routes');
    expect(output).not.toContain('TODO: inject hand-written write use cases');
  });

  it('omits write imports, injections, and routes when generate.writes is false', () => {
    const def = { ...baseEntity, generate: { writes: false } };
    const locals = buildBackendLocals(def, withEntities());
    const output = render('controller.ejs.t', locals);

    // No write route imports or decorators
    expect(output).not.toContain('create-contact.use-case');
    expect(output).not.toContain('update-contact.use-case');
    expect(output).not.toContain('delete-contact.use-case');
    expect(output).not.toContain('@Post()');
    expect(output).not.toContain('@Patch');
    expect(output).not.toContain('@Delete');
    expect(output).not.toContain('CreateContactDto');
    expect(output).not.toContain('UpdateContactDto');

    // And no orphaned TODO stubs either
    expect(output).not.toContain('TODO: Add write routes');

    // Read routes still present
    expect(output).toContain('@Get()');
    expect(output).toContain("@Get(':id')");
  });
});

describe('backend write templates — module rendering', () => {
  it('registers write use cases as providers by default', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('module.ejs.t', locals);

    expect(output).toContain(
      "import { CreateContactUseCase } from './use-cases/create-contact.use-case';",
    );
    expect(output).toContain(
      "import { UpdateContactUseCase } from './use-cases/update-contact.use-case';",
    );
    expect(output).toContain(
      "import { DeleteContactUseCase } from './use-cases/delete-contact.use-case';",
    );
    expect(output).toContain('CreateContactUseCase,');
    expect(output).toContain('UpdateContactUseCase,');
    expect(output).toContain('DeleteContactUseCase,');
  });

  it('omits write use-case providers when generate.writes is false', () => {
    const def = { ...baseEntity, generate: { writes: false } };
    const locals = buildBackendLocals(def, withEntities());
    const output = render('module.ejs.t', locals);

    expect(output).not.toContain('CreateContactUseCase');
    expect(output).not.toContain('UpdateContactUseCase');
    expect(output).not.toContain('DeleteContactUseCase');
  });
});

describe('backend api:false HTTP-surface suppression (ADR-043 §6)', () => {
  it('apiSurface.http.enabled defaults true and flips false when api: false', () => {
    expect(buildBackendLocals(baseEntity, withEntities()).apiSurface.http.enabled).toBe(true);
    expect(
      buildBackendLocals({ ...baseEntity, api: false }, withEntities()).apiSurface.http.enabled,
    ).toBe(false);
  });

  it('module omits the controller import + registration when api: false', () => {
    const locals = buildBackendLocals({ ...baseEntity, api: false }, withEntities());
    const output = render('module.ejs.t', locals);
    // No controller import, empty controllers array — but service + repository stay.
    expect(output).not.toContain("from './contact.controller'");
    expect(output).toContain('controllers: [],');
    expect(output).toContain('ContactService');
    expect(output).toContain('ContactRepository');
  });

  it('module wires the controller normally when api is enabled (default)', () => {
    const locals = buildBackendLocals(baseEntity, withEntities());
    const output = render('module.ejs.t', locals);
    expect(output).toContain("import { ContactController } from './contact.controller';");
    expect(output).toContain('controllers: [ContactController]');
  });

  it('apiSurface.http.enabled is false for the block form api: { enabled: false } (hygen half of the pair)', () => {
    const locals = buildBackendLocals({ ...baseEntity, api: { enabled: false } }, withEntities());
    expect(locals.apiSurface.http.enabled).toBe(false);
  });

  const barrelCases: Array<[string, Record<string, unknown>]> = [
    ['api: false', { api: false }],
    ['api: { enabled: false }', { api: { enabled: false } }],
  ];
  for (const [form, patch] of barrelCases) {
    it(`barrel exports no controller when ${form} (#811)`, () => {
      const locals = buildBackendLocals({ ...baseEntity, ...patch }, withEntities());
      const output = render('index.ejs.t', locals);
      expect(output).not.toContain('ContactController');
      expect(output).not.toContain("'./contact.controller'");
      expect(output).toContain('// Value exports (module, service)\n');
      expect(output).toContain("export { ContactsModule } from './contacts.module';");
      expect(output).toContain("export { ContactService } from './contact.service';");
      for (const t of [
        "export type { Contact } from './contact.entity';",
        "export type { CreateContactDto } from './dto/create-contact.dto';",
        "export type { UpdateContactDto } from './dto/update-contact.dto';",
        "export type { ContactOutputDto } from './dto/contact-output.dto';",
        "export type { ListContactsQueryDto } from './dto/list-contacts.query';",
      ]) {
        expect(output).toContain(t);
      }
    });
  }

  for (const [label, patch] of [
    ['default (no api:)', {}],
    ['api: { enabled: true }', { api: { enabled: true } }],
  ] as Array<[string, Record<string, unknown>]>) {
    it(`barrel exports the controller for ${label} (#811 pin)`, () => {
      const locals = buildBackendLocals({ ...baseEntity, ...patch }, withEntities());
      const output = render('index.ejs.t', locals);
      expect(output).toContain("export { ContactController } from './contact.controller';");
      expect(output).toContain('// Value exports (module, service, controller)');
    });
  }
});
