/**
 * The API document leaves out the two connect addresses (AUTH-2): a real document, built over the real `AuthController`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AuthController } from '../../../../../runtime/subsystems/auth/controllers/auth.controller';
import { startNestApp } from './_oauth-app';

/** The metadata `AuthController` sets: `@ApiExcludeController()`'s own. */
const EXCLUDE = 'swagger/apiExcludeController';

let app: Awaited<ReturnType<typeof startNestApp>>;
beforeAll(async () => {
  app = await startNestApp('Express');
});
afterAll(() => app.close());

const paths = () => Object.keys(SwaggerModule.createDocument(app.nest, new DocumentBuilder().build()).paths);

describe("Nest's API document", () => {
  it('has neither connect address', () => {
    expect(paths()).toEqual([]);
  });

  it('has both once the line that leaves them out is gone', () => {
    const excluded = Reflect.getMetadata(EXCLUDE, AuthController) as unknown;
    Reflect.deleteMetadata(EXCLUDE, AuthController);
    try {
      expect(paths()).toEqual(['/auth/{provider}/connect', '/auth/{provider}/callback']);
    } finally {
      Reflect.defineMetadata(EXCLUDE, excluded, AuthController);
    }
  });
});
