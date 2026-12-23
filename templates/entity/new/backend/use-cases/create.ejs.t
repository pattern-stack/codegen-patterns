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
<% if (hasEmits && createEventType) { -%>
<% if (patternStackWiring) { -%>
import type { TypedEventBus } from '<%= typedEventBusImport %>';
<% } else if (typedEventBusImport === eventsTokenImport) { -%>
import { TYPED_EVENT_BUS, TypedEventBus } from '<%= eventsTokenImport %>';
<% } else { -%>
import { TYPED_EVENT_BUS } from '<%= eventsTokenImport %>';
import { TypedEventBus } from '<%= typedEventBusImport %>';
<% } -%>
import { tryGetRequester } from '<%= tenantContextImport %>';
<% } -%>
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
 * FieldDefinition lookup internally). Atomicity comes from the shared tx;
 * each service still only writes its own domain.
<% if (hasEmits && createEventType) { -%>
 *
 * EXTENSION POINT (EVT-7): verify payload mapping against
 * events/<%= createEventType.type %>.yaml before shipping.
<% } -%>
 */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(
    private readonly service: <%= classNames.service %>,
    private readonly fields: FieldValueService,
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>private readonly db: DrizzleClient,
<% if (hasEmits && createEventType) { -%>
    <%= patternStackWiring ? '' : '@Inject(TYPED_EVENT_BUS) ' %>private readonly typedEvents: TypedEventBus,
<% } -%>
  ) {}

  async execute(
    dto: <%= classNames.createDto %> & { fields?: globalThis.Record<string, unknown> },
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
<% if (hasEmits && createEventType) { -%>
    const requester = tryGetRequester();
<% } -%>
    return this.db.transaction(async (tx) => {
      const { fields, ...core } = dto;
      const entity = await this.service.create(core as <%= classNames.createDto %>, tx);
      if (fields && globalThis.Object.keys(fields).length > 0) {
        await this.fields.upsertFieldsTransactional(
          '<%= entityName %>',
          entity.id,
          entity.userId,
          fields,
          tx,
        );
      }
<% if (hasEmits && createEventType) { -%>
      // TODO: verify payload mapping against events/<%= createEventType.type %>.yaml
      await this.typedEvents.publish(
        '<%= createEventType.type %>',
        entity.id,
        {
<% createEventType.payloadMap.forEach((p) => { -%>
          <%= p.camelKey %>: <%- p.expression %>,<% if (p.todo) { %> // TODO: <%= p.todo %><% } %>

<% }) -%>
        },
        {
          tx,
          metadata: requester ? { userId: requester.userId } : undefined,
        },
      );
<% } -%>
      return entity;
    });
  }
}
<% } else { -%>
<% if (hasEmits && createEventType) { -%>
<% if (!patternStackWiring) { -%>
import { Injectable, Inject } from '@nestjs/common';
import { DRIZZLE } from '<%= drizzleTokenImport %>';
<% } -%>
import type { DrizzleClient } from '<%= drizzleTypeImport %>';
<% if (patternStackWiring) { -%>
import type { TypedEventBus } from '<%= typedEventBusImport %>';
<% } else if (typedEventBusImport === eventsTokenImport) { -%>
import { TYPED_EVENT_BUS, TypedEventBus } from '<%= eventsTokenImport %>';
<% } else { -%>
import { TYPED_EVENT_BUS } from '<%= eventsTokenImport %>';
import { TypedEventBus } from '<%= typedEventBusImport %>';
<% } -%>
import { tryGetRequester } from '<%= tenantContextImport %>';
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.createDto %> } from '../dto/create-<%= entityFileStem %>.dto';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';
<% } -%>

/**
 * EXTENSION POINT (EVT-7): verify payload mapping against
 * events/<%= createEventType.type %>.yaml before shipping.
 */
<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(
    private readonly service: <%= classNames.service %>,
    <%= patternStackWiring ? '' : '@Inject(DRIZZLE) ' %>private readonly db: DrizzleClient,
    <%= patternStackWiring ? '' : '@Inject(TYPED_EVENT_BUS) ' %>private readonly typedEvents: TypedEventBus,
  ) {}

  async execute(
    dto: <%= classNames.createDto %>,
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
    const requester = tryGetRequester();
    return this.db.transaction(async (tx) => {
      const entity = await this.service.create(dto, tx);
      // TODO: verify payload mapping against events/<%= createEventType.type %>.yaml
      await this.typedEvents.publish(
        '<%= createEventType.type %>',
        entity.id,
        {
<% createEventType.payloadMap.forEach((p) => { -%>
          <%= p.camelKey %>: <%- p.expression %>,<% if (p.todo) { %> // TODO: <%= p.todo %><% } %>

<% }) -%>
        },
        {
          tx,
          metadata: requester ? { userId: requester.userId } : undefined,
        },
      );
      return entity;
    });
  }
}
<% } else { -%>
<% if (!patternStackWiring) { -%>
import { Injectable } from '@nestjs/common';
<% } -%>
import { <%= classNames.service %> } from '../<%= entityFileStem %>.service';
import type { <%= classNames.createDto %> } from '../dto/create-<%= entityFileStem %>.dto';
<% if (isInheritanceChild) { -%>
import type { <%= classNames.entity %>Flat } from '../<%= entityFileStem %>.repository';
<% } else { -%>
import type { <%= classNames.entity %> } from '../<%= entityFileStem %>.entity';
<% } -%>

<% if (!patternStackWiring) { -%>
@Injectable()
<% } -%>
export class <%= classNames.createUseCase %> {
  constructor(private readonly service: <%= classNames.service %>) {}

  async execute(
    dto: <%= classNames.createDto %>,
  ): Promise<<%= classNames.entity %><%= isInheritanceChild ? 'Flat' : '' %>> {
    return this.service.create(dto);
  }
}
<% } -%>
<% } -%>
