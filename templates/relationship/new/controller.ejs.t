---
to: "<%= outputPaths.controller %>"
force: true
---
<%- typeof generatedBanner !== 'undefined' ? generatedBanner : '' %>
import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { SignedInGuard } from '<%= signedInGuardImport %>';
import { <%= classNames.findByIdUseCase %> } from './use-cases/find-<%= entityFileStem %>-by-id.use-case';
import { <%= classNames.listUseCase %> } from './use-cases/list-<%= entityPluralFileStem %>.use-case';
import type { <%= classNames.entity %> } from './<%= entityFileStem %>.entity';
// Write use cases must be hand-written. Import them here when ready.

@UseGuards(SignedInGuard)
@Controller('<%= entityNamePlural %>')
export class <%= classNames.controller %> {
  constructor(
    // All routes go through use cases (ADR-003 — no controller → service shortcuts)
    private readonly findByIdUseCase: <%= classNames.findByIdUseCase %>,
    private readonly listUseCase: <%= classNames.listUseCase %>,
    // TODO: inject hand-written write use cases here
  ) {}

  @Get()
  async getAll(): Promise<<%= classNames.entity %>[]> {
    return this.listUseCase.execute();
  }

  @Get(':id')
  async getById(@Param('id') id: string): Promise<<%= classNames.entity %> | null> {
    return this.findByIdUseCase.execute(id);
  }

  // TODO: Add write routes. Each must call a hand-written use case, not the service.
  // Example:
  // @Post()
  // async create(@Body() dto: <%= classNames.createDto %>): Promise<<%= classNames.entity %>> {
  //   return this.createUseCase.execute(dto);
  // }
}
