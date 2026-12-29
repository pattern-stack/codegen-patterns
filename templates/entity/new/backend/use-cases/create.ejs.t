---
to: "<%= outputPaths.createUseCase %>"
skip_if: "<%= !outputPaths.createUseCase %>"
force: true
---
<%- generatedBanner %>
<% if (eavEnabled) { -%>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject } from '@nestjs/common';
import { DRIZZLE } from '<%= drizzleTokenImport %>';
<% } -%>
import type { DrizzleClient } from '<%= drizzleTypeImport %>';
import { FieldValueService } from '<%= eavFieldValueUseCaseImportDir %>/<%= eavFieldValueStem %>.service';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.createDto %> } from '../dto/create-<%= entityFileStem %>.dto';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';
<% } -%>

/**
 * EAV compound-write use case (ADR-13).
 *
 * Splits `{ fields, ...core }` from the DTO and persists both halves in a
 * single transaction: core columns go to the <%= entityName %> table via
 * <%= classNames.service %>, dynamic `fields` go to `field_values` via
 * FieldValueService.upsertFieldsTransactional (which owns the
 * FieldDefinition lookup internally). Atomicity comes from the shared tx, and
 * the service records the write's events in it.
 */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(
    private readonly service: <%= classNames.service %>,
    private readonly fields: FieldValueService,
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>private readonly db: DrizzleClient,
  ) {}

  async execute(
    dto: <%= classNames.createDto %> & { fields?: globalThis.Record<string, unknown> },
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
    const { fields, ...core } = dto;
    const saves = fields !== undefined && globalThis.Object.keys(fields).length > 0;
    // Every permission is asked for before the first write: an event of a refused one may be out already.
    if (saves) this.fields.requireFieldsWrite();
    return this.db.transaction(async (tx) => {
      const entity = await this.service.create(core as <%= classNames.createDto %>, tx);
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
<% } else if (createParts.length > 0) { -%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { eachAt } from '<%= eachAtImport %>';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
<%_ createParts.forEach(p => { _%>
import { <%= p.serviceClass %> } from '<%= p.serviceImport %>';
<%_ }) _%>
import type { <%= classNames.createDto %> } from '../dto/create-<%= entityFileStem %>.dto';
import type { <%= savedRow.type %> } from '../<%= entityFileStem %>.<%= savedRow.file %>';

/** A new <%= entityName %> with its parts, in one transaction (PART-4): all of it is saved, or none. */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(
    private readonly service: <%= classNames.service %>,
<%_ createParts.forEach(p => { _%>
    private readonly <%= p.property %>: <%= p.serviceClass %>,
<%_ }) _%>
  ) {}

  async execute(
    dto: <%= classNames.createDto %>,
  ): Promise<
    <%= savedRow.type %> & {
<%_ createParts.forEach(p => { _%>
      <%= p.key %>: Array<globalThis.Awaited<globalThis.ReturnType<<%= p.serviceClass %>['createWithOwner']>>>;
<%_ }) _%>
    }
  > {
    const { <% createParts.forEach((p) => { %><%= p.key %>: <%= p.key %>Sent = [], <% }) %>...own } = dto;
    if (<%- createParts.map((p) => `${p.key}Sent.length === 0`).join(' && ') %>) {
      return { ...(await this.service.create(own))<% createParts.forEach((p) => { %>, <%= p.key %>: []<% }) %> };
    }
    // Every permission is asked for before the first write: an event of a refused one may be out already.
<%_ createParts.forEach(p => { _%>
<%_ if (createParts.length > 1) { _%>
    if (<%= p.key %>Sent.length > 0) this.<%= p.property %>.requireCreateWithOwner();
<%_ } else { _%>
    this.<%= p.property %>.requireCreateWithOwner();
<%_ } _%>
<%_ }) _%>
    return this.service.inTransaction(async (tx) => {
      const row = await this.service.create(own, tx);
<%_ createParts.forEach(p => { _%>
      const <%= p.key %>Saved = await eachAt('<%= p.key %>', <%= p.key %>Sent, (part) => this.<%= p.property %>.createWithOwner(row, part, tx));
<%_ }) _%>
      return {
        ...row,
<%_ createParts.forEach(p => { _%>
        <%= p.key %>: <%= p.key %>Saved,
<%_ }) _%>
      };
    });
  }
}
<% } else { -%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.createDto %> } from '../dto/create-<%= entityFileStem %>.dto';
import type { <%= savedRow.type %> } from '../<%= entityFileStem %>.<%= savedRow.file %>';

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(
    dto: <%= classNames.createDto %>,
  ): Promise<<%= savedRow.type %>> {
    return this.service.create(dto);
  }
}
<% } -%>
