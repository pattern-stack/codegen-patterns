
import { Injectable } from '@nestjs/common';
import { LeadService } from '../lead.service';
import type { LeadShapes, LeadReadOptions, LeadResultOfRead } from '../lead.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindLeadByIdUseCase {
  constructor(private readonly service: LeadService) {}

  execute<R extends LeadReadOptions = typeof LeadShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<LeadResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
