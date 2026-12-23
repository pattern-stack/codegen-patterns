
import { Injectable } from '@nestjs/common';
import { CrateService } from '../crate.service';
import type { CrateInclude, CrateNoInclude, CrateFlat } from '../crate.repository';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindCrateByIdUseCase {
  constructor(private readonly service: CrateService) {}

  execute<TWith extends CrateInclude & { parcel?: never } = CrateNoInclude>(
    id: string,
    include?: TWith,
  ): Promise<CrateFlat<TWith>> {
    return this.service.get(id, include);
  }
}
