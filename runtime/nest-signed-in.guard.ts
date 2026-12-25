/**
 * The generated routes need somebody signed in (Nest). Every generated controller is printed with
 * `@UseGuards(SignedInGuard)`, so an app has it by regenerating, whichever sign-in it uses and with or without the auth
 * subsystem. The live feeds' controller (`sync/nest.ts`) carries it too. There is no option that turns it off.
 *
 * It reads the requester, and asks no sign-in itself: the generated `AccessModule` has entered every request as somebody
 * or as `NOBODY` before any guard runs (`nest-access.module.ts`), over the app's `IUserContext`. A step of the app's own
 * that calls `withRequester` counts too. A requester that names nobody (a tenant and no more) is not somebody.
 *
 * Only the generated routes: a route of the app's own answers as the app decides, unless the app imports `AuthModule`,
 * whose guard is on every route. Nothing binds this one for the whole app, so a `@MessagePattern` handler or a gateway never
 * meets it. A controller's guards run after the app's global ones, so those still decide first.
 */
import { Injectable, SetMetadata, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { namesNobody, tryGetRequester } from './base-classes/tenant-context';
import { errorBody } from './errors';
import { nobodySignedIn } from './requester';

export const IS_PUBLIC_KEY = 'auth:isPublic';

/**
 * This route, or every route of this controller, answers somebody nobody signed in as: an OAuth callback, a login, a health
 * check. For `AuthModule`'s guard on every route and for `SignedInGuard` on the generated ones. Use it sparingly.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC_KEY, true);

@Injectable()
export class SignedInGuard implements CanActivate {
  // Made here, not injected: a package-mode app may hold a second copy of `@nestjs/core`, whose `Reflector` is another token
  // (ADR-037).
  private readonly reflector = new Reflector();

  canActivate(context: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()])) return true;
    const requester = tryGetRequester();
    if (requester !== undefined && !namesNobody(requester)) return true;
    // Nest's own exception with the runtime's body, so an app without `KnownErrorsModule` answers it too.
    throw new UnauthorizedException(errorBody(nobodySignedIn()));
  }
}
