import {
  NodeEnv,
  validateEnv,
  type EnvironmentVariables,
} from './env.validation.js';

/** Typed, centralized application configuration. Read it through ConfigService<AppConfig, true>. */
export interface AppConfig {
  env: NodeEnv;
  port: number;
  apiPrefix: string;
  corsOrigins: string[];
  swaggerEnabled: boolean;
  supabase: {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
    jwksUrl?: string;
    jwtSecret?: string;
  };
  auth: { bffSecret?: string; rateLimitSecret?: string };
  databaseUrl: string;
  database: {
    url: string;
    poolMax: number;
    prepare: boolean;
    connectTimeoutSeconds: number;
  };
  throttle: { ttlMs: number; limit: number };
  checkout: { reservationMinutes: number };
  cron: { secret?: string };
  razorpay: { apiBaseUrl?: string };
  customDomains: { rootDomain?: string; aRecord: string; cname: string };
  /** StoreForge's OWN Razorpay account, used to collect subscription payments from tenants. Optional. */
  razorpayPlatform: {
    keyId?: string;
    keySecret?: string;
    webhookSecret?: string;
  };
}

/** Pure mapping from validated environment variables to AppConfig. */
export function buildConfig(env: EnvironmentVariables): AppConfig {
  return {
    env: env.NODE_ENV,
    port: env.PORT,
    apiPrefix: env.API_PREFIX,
    corsOrigins: env.CORS_ORIGINS.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    // Swagger is on by default except in production, where it must be enabled explicitly.
    swaggerEnabled: env.SWAGGER_ENABLED ?? env.NODE_ENV !== NodeEnv.Production,
    supabase: {
      url: env.SUPABASE_URL.replace(/\/$/, ''),
      anonKey: env.SUPABASE_ANON_KEY,
      serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
      jwksUrl: env.SUPABASE_JWKS_URL,
      jwtSecret: env.SUPABASE_JWT_SECRET,
    },
    auth: {
      bffSecret: env.AUTH_BFF_SECRET,
      rateLimitSecret: env.RATE_LIMIT_SECRET,
    },
    databaseUrl: env.DATABASE_URL,
    database: {
      url: env.DATABASE_URL,
      poolMax: env.DB_POOL_MAX,
      prepare: env.DB_PREPARE,
      connectTimeoutSeconds: env.DB_CONNECT_TIMEOUT_SECONDS,
    },
    throttle: {
      ttlMs: env.THROTTLE_TTL_SECONDS * 1000,
      limit: env.THROTTLE_LIMIT,
    },
    checkout: { reservationMinutes: env.CHECKOUT_RESERVATION_MINUTES },
    cron: { secret: env.CRON_SECRET },
    razorpay: { apiBaseUrl: env.RAZORPAY_API_BASE_URL },
    customDomains: {
      rootDomain: env.PLATFORM_ROOT_DOMAIN?.trim().toLowerCase() || undefined,
      aRecord: env.CUSTOM_DOMAIN_A_RECORD,
      cname: env.CUSTOM_DOMAIN_CNAME.trim().toLowerCase(),
    },
    razorpayPlatform: {
      keyId: env.RAZORPAY_PLATFORM_KEY_ID,
      keySecret: env.RAZORPAY_PLATFORM_KEY_SECRET,
      webhookSecret: env.RAZORPAY_PLATFORM_WEBHOOK_SECRET,
    },
  };
}

/** ConfigModule `load` factory. Defaults live only in EnvironmentVariables. */
export default (): AppConfig => buildConfig(validateEnv(process.env));
