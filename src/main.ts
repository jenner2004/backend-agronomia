import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { errorDeValidacion } from './common/validacion/mensajes-validacion';

/**
 * Normaliza un origen de CORS: quita espacios, comillas, la barra final y
 * cualquier ruta. El navegador envía el origen exacto (ej. http://localhost:3000)
 * y con "http://localhost:3000/" en el .env la petición quedaba bloqueada.
 */
const normalizarOrigen = (valor: string) => {
  const limpio = valor.trim().replace(/^["']|["']$/g, '');
  try {
    return new URL(limpio).origin;
  } catch {
    return limpio;
  }
};

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Solo activar si el backend está detrás de un proxy/balanceador (ej. Nginx);
  // si no, un cliente podría falsear X-Forwarded-For y saltarse el rate limit.
  if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);
  app.use(helmet());

  const frontendAgronomiaUrl =
    process.env.FRONTEND_AGRONOMIA_URL ?? 'http://localhost:3004';
  const frontendLoginUrl = process.env.FRONTEND_LOGIN_URL ?? 'http://localhost:3000';

  const origenes = [frontendAgronomiaUrl, frontendLoginUrl].map(normalizarOrigen);
  // eslint-disable-next-line no-console
  console.log(`CORS permitido para: ${origenes.join(', ')}`);
  app.enableCors({
    origin: origenes,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    credentials: true,
  });

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: errorDeValidacion }),
  );

  const port = process.env.PORT ?? 3006;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`🚀 backend-agronomia escuchando en el puerto ${port}`);
}
bootstrap();
