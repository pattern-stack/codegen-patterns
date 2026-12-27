/**
 * The one sign-in of the scaffold's HTTP tests: two headers the test sends say who is asking and in which tenant. Without
 * `x-user` nobody is signed in, and a generated route answers 401. It names no role, so whoever is signed in has the default one,
 * which holds every permission (`grantEverything`).
 *
 *   createTestingModule({ imports: [AppModule, await signIn()] })
 *   request = as(supertest, app, { userId: USER });    // every request of it is theirs
 *
 * It is bound as an app binds its own: `AccessModule` starts every request as whoever this names, or as nobody. A requester
 * set with `app.use(…)` before `app.init()` is dropped in an app that has that module.
 */
import { Module, type INestApplication, type Type } from '@nestjs/common';
import type { IUserContext } from '@shared/user-context';

export const USER_HEADER = 'x-user';
export const TENANT_HEADER = 'x-tenant-id';
/** Somebody, where the test doesn't care who. */
export const SOMEBODY = '00000000-0000-4000-8000-00000000a11c';

type Asked = { headers: Record<string, string | undefined> };

const byHeader: IUserContext = {
	getCurrentUserId: async (req) => (req as Asked).headers[USER_HEADER] ?? '',
	resolveRequester: async (req) => {
		const { [USER_HEADER]: userId, [TENANT_HEADER]: tenantId } = (req as Asked).headers;
		return { userId, organizationId: null, ...(tenantId === undefined ? {} : { tenantId }) };
	},
};

/** The sign-in, as a module to import beside the scaffold's AppModule, or beside {@link accessStep}. */
export async function signIn(): Promise<Type> {
	const { AUTH_USER_CONTEXT } = await import('@shared/constants/tokens');
	@Module({ providers: [{ provide: AUTH_USER_CONTEXT, useValue: byHeader }] })
	class SignInModule {}
	return SignInModule;
}

/** What the generated modules barrel lists first, for an app that is not the scaffold's AppModule: the errors and the access step. */
export async function accessStep() {
	const { KnownErrorsModule } = await import('@shared/nest-error-filter');
	const { AccessModule } = await import('@shared/nest-access.module');
	const { DEFAULT_ROLE, ROLE_GRANTS } = await import('@gen/generated/permissions');
	return [KnownErrorsModule, AccessModule.forRoot({ source: 'config', grants: ROLE_GRANTS, defaultRole: DEFAULT_ROLE, tenants: true, routed: ['probe'] })];
}

/** supertest over `app`, each request signed in as `userId`. */
export function as(supertest: any, app: INestApplication, { userId = SOMEBODY, tenantId }: { userId?: string; tenantId?: string } = {}): any {
	const agent = supertest.agent(app.getHttpServer()).set(USER_HEADER, userId);
	return tenantId === undefined ? agent : agent.set(TENANT_HEADER, tenantId);
}
