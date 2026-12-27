---
to: "<%= outputPaths.updateUseCase %>"
skip_if: "<%= !outputPaths.updateUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (eavEnabled) { -%>
<% const _options = apiSurface.service.methods.find((m) => m.kind === 'update').params.some((p) => p.name === 'options'); -%>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject } from '@nestjs/common';
import { DRIZZLE } from '<%= drizzleTokenImport %>';
<% } -%>
import type { DrizzleClient } from '<%= drizzleTypeImport %>';
import { FieldValueService } from '<%= eavFieldValueUseCaseImportDir %>/<%= eavFieldValueStem %>.service';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.updateDto %> } from '../dto/update-<%= entityFileStem %>.dto';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';
<% } -%>

/**
 * EAV compound-write use case (ADR-13).
 *
 * Splits `{ fields, ...core }` from the DTO and updates both halves in a
 * single transaction: core columns go to the <%= entityName %> table via
 * <%= classNames.service %>, dynamic `fields` go to `field_values` via
 * FieldValueService.upsertFieldsTransactional (which owns the
 * FieldDefinition lookup internally). Atomicity comes from the shared tx, and
 * the service records the write's events in it.
 */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.updateUseCase %> {
  constructor(
    private readonly service: <%= classNames.service %>,
    private readonly fields: FieldValueService,
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>private readonly db: DrizzleClient,
  ) {}

  async execute(
    id: string,
    dto: <%= classNames.updateDto %> & { fields?: globalThis.Record<string, unknown> },
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
    const { fields, ...core } = dto;
    // Custom fields sent alone are an update of the row too (HTTP-1): its event is recorded and its `updated_at` moves.
    const saves = fields !== undefined && globalThis.Object.keys(fields).length > 0;
    // Every permission is asked for before the first write: an event of a refused one may be out already.
    if (saves) this.fields.requireFieldsWrite();
    return this.db.transaction(async (tx) => {
      const entity = await this.service.update(id, core as <%= classNames.updateDto %>, tx<% if (_options) { %>, { savedBeside: saves }<% } %>);
      if (saves) {
        await this.fields.upsertFieldsTransactional(
          '<%= entityName %>',
          entity.id,
          entity.userId,
          fields,
          tx,
        );
      }
      return entity;
    });
  }
}
<% } else { -%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.updateDto %> } from '../dto/update-<%= entityFileStem %>.dto';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';
<% } -%>

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.updateUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(
    id: string,
    dto: <%= classNames.updateDto %>,
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
    return this.service.update(id, dto);
  }
}
<% } -%>
