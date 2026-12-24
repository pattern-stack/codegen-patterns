/**
 * The one sign-in of the scaffold's HTTP tests: two headers the test sends say who is asking and in which tenant. Without
 * `x-user` nobody is signed in, and a generated route answers 401.
 *
 *   signIn(app);                                       // before app.init()
 *   request = as(supertest, app, { userId: USER });    // every request of it is theirs
 */
import type { INestApplication } from '@nestjs/common';
import type { IUserContext } from '@shared/subsystems/auth/protocols/user-context';

export const USER_HEADER = 'x-user';
export const TENANT_HEADER = 'x-tenant-id';
/** Somebody, where the test doesn't care who. */
export const SOMEBODY = '00000000-0000-4000-8000-00000000a11c';

type Asked = { headers: Record<string, string | undefined> };

export const byHeader: IUserContext = {
	getCurrentUserId: async (req) => (req as Asked).headers[USER_HEADER] ?? '',
	resolveRequester: async (req) => {
		const { [USER_HEADER]: userId, [TENANT_HEADER]: tenantId } = (req as Asked).headers;
		return { userId, organizationId: null, ...(tenantId === undefined ? {} : { tenantId }) };
	},
};

export async function signIn(app: INestApplication): Promise<void> {
	const { makeRequesterContextMiddleware } = await import('@shared/subsystems/auth/middleware/requester-context');
	app.use(makeRequesterContextMiddleware(byHeader));
}

/** supertest over `app`, each request signed in as `userId`. */
export function as(supertest: any, app: INestApplication, { userId = SOMEBODY, tenantId }: { userId?: string; tenantId?: string } = {}): any {
	const agent = supertest.agent(app.getHttpServer()).set(USER_HEADER, userId);
	return tenantId === undefined ? agent : agent.set(TENANT_HEADER, tenantId);
}
