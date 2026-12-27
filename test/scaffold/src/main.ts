import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { signIn } from '../tests/sign-in';
import { AppModule } from './app.module';

class SignedInApp {}

async function bootstrap() {
  // With the tests' sign-in, or it refuses to start. That one believes the `x-user` header, so it listens on this machine alone.
  const app = await NestFactory.create({ module: SignedInApp, imports: [AppModule, await signIn()] });
  app.enableShutdownHooks();
  await app.listen(3000, '127.0.0.1');
  console.log('NestJS scaffold listening on http://localhost:3000');
}

bootstrap().catch((err) => {
  console.error('Failed to start scaffold app:', err);
  process.exit(1);
});
