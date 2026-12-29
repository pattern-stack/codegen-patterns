
import { Injectable } from '@nestjs/common';
import { SkillService } from '../skill.service';
import type { SkillShapes, SkillReadOptions, SkillResultOfRead } from '../skill.shapes';

/** One line (LAYER-2): the service's `get` owns the default shape and the not-found. */
@Injectable()
export class FindSkillByIdUseCase {
  constructor(private readonly service: SkillService) {}

  execute<R extends SkillReadOptions = typeof SkillShapes.http.detailed>(
    id: string,
    read?: R,
  ): Promise<SkillResultOfRead<R>> {
    return this.service.get(id, read);
  }
}
