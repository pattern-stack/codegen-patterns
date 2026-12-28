/**
 * Two writes no generated route has, which both parity apps mount so that a person can try them on another's household (TEN-2).
 * They run as whoever signed in.
 */
import type { HouseholdRepository } from './modules/home/households/household.repository';
import type { HouseholdService } from './modules/home/households/household.service';
import { OutOfScopeWriteError } from './shared/base-classes/inheritance';

export class HouseholdTries {
  constructor(
    private readonly service: Pick<HouseholdService, 'upsertByNaturalKey'>,
    private readonly repository: Pick<HouseholdRepository, 'restore'>,
  ) {}

  async upsert(input: { name: string; slug: string }) {
    try {
      return await this.service.upsertByNaturalKey(input);
    } catch (error) {
      if (error instanceof OutOfScopeWriteError) return { refused: error.name };
      throw error;
    }
  }

  async restore(id: string) {
    return { restored: await this.repository.restore(id) };
  }
}
