
import { Injectable } from '@nestjs/common';
import { AccountService } from '../account.service';
import type { AccountShapes, AccountReadOptions, AccountResultOfRead } from '../account.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindAccountByIdUseCase {
  constructor(private readonly service: AccountService) {}

  execute<R extends AccountReadOptions = typeof AccountShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<AccountResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
