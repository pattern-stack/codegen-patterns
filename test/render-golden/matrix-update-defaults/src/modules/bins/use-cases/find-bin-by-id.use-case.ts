
import { Injectable } from '@nestjs/common';
import { BinService } from '../bin.service';
import type { BinInclude, BinNoInclude, BinFlat } from '../bin.repository';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindBinByIdUseCase {
  constructor(private readonly service: BinService) {}

  execute<TWith extends BinInclude & { tote?: never } = BinNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<BinFlat<TWith>> {
    return this.service.get(id, include);
  }
}
