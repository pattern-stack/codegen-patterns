// CONSUMER-OWNED, not generated — see ./account.ts.
// Mirrors `../entities/price_list_version.yaml`, with the columns `version_of` adds.
import { z } from 'zod';

export const priceListVersionSchema = z.object({
	id: z.string(),
	priceListId: z.string(),
	currency: z.string(),
	number: z.number().nullable(),
	label: z.string().nullable(),
	frozenAt: z.date().nullable(),
	liveFrom: z.date().nullable(),
	liveUntil: z.date().nullable(),
});

export type PriceListVersion = z.infer<typeof priceListVersionSchema>;
