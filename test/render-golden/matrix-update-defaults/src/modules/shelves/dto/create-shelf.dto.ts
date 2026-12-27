
import { z } from 'zod';
import { requestSchema } from '@shared/http/request';

// A body holds these keys and no other: one the server sets, or a misspelt one, is refused by name (HTTP-1).
export const CreateShelfSchema = requestSchema({
  label: z.string(),
  active: z.boolean().default(true),
  archived: z.boolean().default(false),
})
  // What Swagger's "Try it out" prefills (src/derived/examples/).
  .meta({ example: { label: 'Example label', active: true, archived: false } });

export type CreateShelfDto = z.infer<typeof CreateShelfSchema>;
