
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateFieldDefinitionSchema = requestSchema({
  entityType: z.string(),
  key: z.string(),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { entityType: 'Example entity type', key: 'Example key' } });

export type CreateFieldDefinitionDto = z.infer<typeof CreateFieldDefinitionSchema>;
