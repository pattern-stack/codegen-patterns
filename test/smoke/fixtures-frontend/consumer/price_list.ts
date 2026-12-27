// CONSUMER-OWNED, not generated — see ./account.ts.
// Mirrors `../entities/price_list.yaml`.
import { z } from 'zod';

export const priceListSchema = z.object({
	id: z.string(),
	name: z.string(),
});

export type PriceList = z.infer<typeof priceListSchema>;
