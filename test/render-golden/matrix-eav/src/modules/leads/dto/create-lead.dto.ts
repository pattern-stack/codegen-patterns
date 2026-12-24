
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateLeadSchema = requestSchema({
  name: z.string(),
  userId: z.guid(),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { name: 'Example name', userId: '00000000-0000-4000-8000-000000000001' } });

export type CreateLeadDto = z.infer<typeof CreateLeadSchema>;
