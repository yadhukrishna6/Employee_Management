import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import { env } from './config/env';
import { apiRouter } from './routes';
import { errorHandler } from './middleware/error.middleware';
import { ULPClient } from './licensing/ulp-lite';

export const createApp = (): Express => {
  const app = express();

  // Security HTTP headers
  app.use(helmet());

  // CORS configuration
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (e.g. mobile apps, curl, server-to-server)
        if (!origin) return callback(null, true);
        if (env.CORS_ORIGIN === '*' || env.CORS_ORIGIN.split(',').map((o) => o.trim()).includes(origin)) {
          return callback(null, true);
        }
        // Allow localhost and vercel preview domains in non-strict modes
        if (origin.includes('localhost') || origin.endsWith('.vercel.app') || origin.endsWith('.render.com')) {
          return callback(null, true);
        }
        return callback(null, true);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  // Request logging
  if (env.NODE_ENV !== 'test') {
    app.use(morgan(env.NODE_ENV === 'development' ? 'dev' : 'combined'));
  }

  // JSON & URL-encoded request body parsing
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  const ulp = new ULPClient({
    endpoint: 'https://invoice-test-api.blueleaftechit.com',
    vendorId: 'f8c19636-f75b-4aff-aad1-15ac8a1032d5',
    productCode: 'EMP-MGT',
    // Vendor Ed25519 public key (kid k-f8c19636-mx5wgnqf-bee6bc). Public, safe to commit; ULP_PUBLIC_KEY overrides it.
    trustedPublicKeyPem: process.env.ULP_PUBLIC_KEY || `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAjPcl83T6RDugQNK+7zVoKyE8BEEBmfqpJXevssoseyo=
-----END PUBLIC KEY-----`,
    licenseKey: process.env.ULP_LICENSE_KEY!,
    machineFingerprint: process.env.ULP_MACHINE_ID || undefined,
  });
  ulp.ensureActivated(process.env.ULP_ACTIVATION_TOKEN)   // first start only
    .then(() => ulp.startHeartbeat())
    .catch((e) => console.error('License activation failed:', e.message));

  // before your routes:
  app.get('/api/ulp/status', async (req, res) => res.json(await ulp.state(!!req.query.refresh)));
  app.use((req, res, next) => {
    const s = ulp.verifyLocal();                            // no network
    if (!s.locked) return next();
    res.status(s.httpStatus()).json({ error: 'license_inactive', ulp: s });
  });

  // API Routes (supports /api and root routes)
  app.use('/api', apiRouter);
  app.use('/', apiRouter);

  // 404 Handler
  app.use('*', (req, res) => {
    res.status(404).json({
      success: false,
      message: `Route ${req.originalUrl} not found`,
    });
  });

  // Centralized Error Handling Middleware
  app.use(errorHandler);

  return app;
};
