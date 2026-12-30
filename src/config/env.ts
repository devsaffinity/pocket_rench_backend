import 'dotenv/config';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(def ? 'true' : 'false')
    .transform((v) => v === 'true' || v === '1');

const list = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  API_PUBLIC_URL: z.string().default('http://localhost:4000'),
  CORS_ORIGINS: list,
  LOG_LEVEL: z.string().default('info'),
  RUN_WORKER_IN_API: bool(true),

  MONGODB_URI: z.string().default('mongodb://localhost:27017/pocketwrench'),
  REDIS_URL: z.string().optional().transform((v) => v || undefined),

  JWT_ACCESS_SECRET: z.string().min(32).default('dev-access-secret-dev-access-secret-dev'),
  JWT_REFRESH_SECRET: z.string().min(32).default('dev-refresh-secret-dev-refresh-secret-de'),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  REFRESH_TOKEN_SHORT_TTL_DAYS: z.coerce.number().default(1),
  OTP_TTL_MINUTES: z.coerce.number().default(10),
  GOOGLE_CLIENT_IDS: list,
  APPLE_CLIENT_IDS: list,

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_UPLOAD_DIR: z.string().default('uploads'),
  AWS_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional(),
  PUBLIC_MEDIA_BASE_URL: z.string().optional().transform((v) => v || undefined),

  EMAIL_DRIVER: z.enum(['console', 'ses']).default('console'),
  EMAIL_FROM: z.string().default('Pocket Wrench <no-reply@example.com>'),
  SUPPORT_EMAIL: z.string().default('support@example.com'),
  SMS_DRIVER: z.enum(['console', 'sns']).default('console'),
  PUSH_DRIVER: z.enum(['console', 'fcm']).default('console'),
  FIREBASE_SERVICE_ACCOUNT_BASE64: z.string().optional(),

  PAYMENTS_DRIVER: z.enum(['mock', 'stripe']).default('mock'),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_CONNECT_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_CONNECT_RETURN_URL: z.string().default('https://example.com/payouts/return'),
  STRIPE_CONNECT_REFRESH_URL: z.string().default('https://example.com/payouts/refresh'),
  APPLE_MERCHANT_ID: z.string().optional(),
  /** Must match the API version used by the Stripe mobile SDK (see its docs for PaymentSheet). */
  STRIPE_MOBILE_API_VERSION: z.string().default('2024-06-20'),

  /** Admin panel (served separately; it calls /api/admin through a same-origin proxy). */
  ADMIN_APP_URL: z.string().default('http://localhost:3000'),
  ADMIN_JWT_SECRET: z.string().min(32).default('dev-admin-secret-dev-admin-secret-dev-ad'),
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().default(12),
  ADMIN_REMEMBER_ME_DAYS: z.coerce.number().default(14),

  SERVICE_FEE_PERCENT: z.coerce.number().min(0).max(100).default(5),
  COMMISSION_PERCENT: z.coerce.number().min(0).max(100).default(15),
  PAYOUT_RELEASE_DAYS: z.coerce.number().min(0).default(3),
  AUTO_RESOLVE_DAYS: z.coerce.number().min(1).default(7),
  REFUND_WINDOW_DAYS: z.coerce.number().min(1).default(30),
  MECHANIC_REFUND_RESPONSE_HOURS: z.coerce.number().min(1).default(48),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

if (isProd) {
  const problems: string[] = [];
  if (env.JWT_ACCESS_SECRET.startsWith('dev-') || env.JWT_REFRESH_SECRET.startsWith('dev-'))
    problems.push('JWT secrets must be set');
  if (env.ADMIN_JWT_SECRET.startsWith('dev-')) problems.push('ADMIN_JWT_SECRET must be set');
  if (env.STORAGE_DRIVER === 's3' && (!env.S3_BUCKET || !env.PUBLIC_MEDIA_BASE_URL))
    problems.push('S3_BUCKET and PUBLIC_MEDIA_BASE_URL are required with STORAGE_DRIVER=s3');
  if (env.PAYMENTS_DRIVER === 'stripe' && (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET))
    problems.push('STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are required with PAYMENTS_DRIVER=stripe');
  if (problems.length) {
    console.error('Production configuration errors:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
}
if (env.PAYMENTS_DRIVER === 'stripe' && !env.STRIPE_SECRET_KEY) {
  console.error('STRIPE_SECRET_KEY is required with PAYMENTS_DRIVER=stripe');
  process.exit(1);
}
