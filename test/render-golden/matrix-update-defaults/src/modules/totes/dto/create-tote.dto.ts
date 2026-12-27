
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateToteSchema = requestSchema({
  kind: z.enum(['loose']),
  fragile: z.boolean().default(false),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { kind: 'loose', fragile: false } });

export type CreateToteDto = z.infer<typeof CreateToteSchema>;
