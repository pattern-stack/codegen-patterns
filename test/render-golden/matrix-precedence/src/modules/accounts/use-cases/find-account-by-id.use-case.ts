
import { Injectable, NotFoundException } from '@nestjs/common';
import { AccountService } from '../account.service';
import { AccountShapes, type AccountReadOptions, type AccountResultOfRead } from '../account.shapes';

@Injectable()
export class FindAccountByIdUseCase {
  constructor(private readonly service: AccountService) {}

  /**
   * SHAPES-1 (ADR-048 §3): with no `read`, a account comes back `detailed` — every column, each entity it
   * refers to as its reference, its parts in full — in one statement. A caller passing its own read options (the
   * controller's HTTP default widened by an allowlisted `?include=`, or an internal caller's) gets exactly those, and
   * the exact nested result type, because `R` is inferred at the call site.
   */
  async execute<R extends AccountReadOptions = typeof AccountShapes.detailed>(
    id: string,
    read?: R,
  ): Promise<AccountResultOfRead<R>> {
    // The repository's result type is `ResultOf` over the same options; the service's generic parameters cannot be
    // inferred through `R`, so the row is typed by the read that produced it.
    const entity = (await this.service.findById(id, (read ?? AccountShapes.detailed) as never)) as unknown as
      | AccountResultOfRead<R>
      | null;
    if (entity === null || entity === undefined) {
      throw new NotFoundException(`Account not found: ${id}`);
    }
    return entity;
  }
}
