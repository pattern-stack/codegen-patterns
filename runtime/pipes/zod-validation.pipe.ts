/**
 * ZodValidationPipe
 *
 * Validates an incoming request body (or any decorated value) against a
 * Zod schema at the controller boundary. Intended for use with Nest's
 * `@Body(new ZodValidationPipe(MySchema))` pattern so generated
 * controllers get runtime validation without relying on a global pipe
 * that every consumer would have to opt into.
 *
 * Why a pipe (vs. validating inside the use case): validation is a
 * presentation-layer concern (ADR-003). The use case should receive a
 * type-safe, already-validated DTO; surfacing a `ZodError` at the pipe
 * stage produces the standard 400 BadRequest response shape that HTTP
 * clients expect.
 *
 * On success: returns parsed, coerced data.
 * On failure: throws BadRequestException with a structured `issues` array
 * (path / code / message) — richer than `.flatten()` for API consumers. The
 * codes and messages are Zod 4's (`invalid_value`, `invalid_format`, …;
 * ZOD-1, docs/MIGRATION-zod4.md).
 *
 * One pipe instance per route (cheap — instantiated at module load). Keeps
 * validation explicit in the generated code; no metadata/reflection magic.
 *
 * Vendored into consumer projects at `src/shared/pipes/zod-validation.pipe.ts`
 * via `codegen project init` (see init-scaffold's VENDORED_RUNTIME_FILES).
 */
import {
  BadRequestException,
  Injectable,
  PipeTransform,
  type ArgumentMetadata,
} from '@nestjs/common';
import type { z } from 'zod';
import { validationErrorBody } from '../validation-error';

@Injectable()
export class ZodValidationPipe<TSchema extends z.ZodType = z.ZodType>
  implements PipeTransform
{
  /** `read`: what the schema checks, made of what was sent. A search with custom fields gathers their keys (`queryWithFields`). */
  constructor(private readonly schema: TSchema, private readonly read: (sent: unknown) => unknown = (sent) => sent) {
    // Now, while the controller loads: a schema that can't check anything would let the app start and fail each request.
    if (typeof schema.safeParse !== 'function') throw new Error('ZodValidationPipe was given no Zod schema.');
  }

  transform(value: unknown, _metadata: ArgumentMetadata): unknown {
    const result = this.schema.safeParse(this.read(value));
    if (result.success) {
      return result.data;
    }
    throw new BadRequestException(validationErrorBody(result.error.issues));
  }
}

