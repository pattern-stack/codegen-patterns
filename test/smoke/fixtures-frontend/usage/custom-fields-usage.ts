// Custom fields, as a screen reads and writes them (FIELDS-2): every row type whose answer holds them says so, and a
// reference does not. A key's name is not checked, because the workspace defines it.
import { purchaseApi, quoteApi, supplierApi } from '../apps/frontend/src/generated/api/index';
import { usePurchase, useQuote, useSupplier, useUpdatePurchase } from '../apps/frontend/src/generated/entities/index';
import { usePurchaseGraph } from '../apps/frontend/src/generated/graph/index';
import type {
	Purchase,
	PurchaseDetailed,
	PurchaseLineAsPart,
	PurchaseSummary,
	QuoteSummary,
	SupplierReference,
} from '../apps/frontend/src/generated/rows/index';

type Value = string | boolean | string[] | undefined;

export async function customFieldsOfEveryRow(id: string) {
	// A REST hook's row.
	const supplier: Value = useSupplier(id).data?.fields.budget;
	// A live row.
	const live: Value = usePurchase(id).data?.fields.budget;
	// A graph row, and a to-many branch of it.
	const graph = usePurchaseGraph(id, { account: true, lines: true }).data;
	const root: Value = graph?.fields.budget;
	const branch: Value = graph?.lines[0]?.fields.budget;
	// A part nested in its owner.
	const detailed: PurchaseDetailed = await purchaseApi.get(id);
	const part: PurchaseLineAsPart | undefined = detailed.lines[0];
	const nested: Value = part?.fields.budget;
	const listed: PurchaseSummary | undefined = (await purchaseApi.list()).items[0];
	const written: Purchase = await purchaseApi.update(id, { fields: { budget: 12, stage: null } });
	await useUpdatePurchase().mutateAsync({ id, data: { fields: { budget: '12.00' } } });
	await supplierApi.create({ name: 'n', fields: { tags: ['a'] } });
	// @ts-expect-error what is read is text, a boolean or a list: never a number
	const number: number = written.fields.budget;

	// A reference names a record: it has none of its fields.
	const quote = await quoteApi.get(id);
	const reference: SupplierReference = quote.supplier;
	// @ts-expect-error
	reference.fields;
	// A declared summary with no `fields`: no list row has them, nor what the hooks keep. One record has.
	const summary: QuoteSummary | undefined = (await quoteApi.list()).items[0];
	// @ts-expect-error
	summary?.fields;
	// @ts-expect-error
	useQuote(id).data?.fields;
	const one: Value = quote.fields.budget;
	const changed: Value = (await quoteApi.update(id, { title: 't' })).fields.budget;
	return { supplier, live, root, branch, nested, listed: listed?.fields.budget, number, one, changed };
}
