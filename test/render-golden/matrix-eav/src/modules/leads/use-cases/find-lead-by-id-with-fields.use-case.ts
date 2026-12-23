
import { Injectable } from '@nestjs/common';
import { LeadService } from '../lead.service';
import type { Lead } from '../lead.entity';

@Injectable()
/** One line: the service's `findByIdWithFields` merges the custom fields and throws on a missing row (LAYER-2). */
export class FindLeadByIdWithFieldsUseCase {
  constructor(private readonly service: LeadService) {}

  async execute(
    id: string,
  ): Promise<Lead & { fields: globalThis.Record<string, unknown> }> {
    return this.service.findByIdWithFields(id);
  }
}
