import os from 'node:os';
import { randomUUID } from 'node:crypto';

// A Docker process reuses the container's hostname and PID 1 after a restart.
const bootId = randomUUID().slice(0, 12);

export function env(name: string, def?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== '') return v;
  if (def !== undefined) return def;
  throw new Error(`missing required environment variable ${name}`);
}
export const envInt = (name: string, def: number): number => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : Number.parseInt(v, 10);
};
export const envFloat = (name: string, def: number): number => {
  const v = process.env[name];
  return v === undefined || v === '' ? def : Number.parseFloat(v);
};
export const envBool = (name: string, def: boolean): boolean => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};

export type RuntimeRole = 'api' | 'worker' | 'all';

export interface KernelConfig {
  service: string;
  instance: string;
  role: RuntimeRole;
  port: number;
  databaseUrl: string | null;
  redisUrl: string;
  amqpUrl: string;
  s3: { endPoint: string; port: number; useSSL: boolean; accessKey: string; secretKey: string; region: string };
  jwtSecret: string;
  serviceToken: string;
  qrSecret: string;
  webhookSecret: string;
  publicBaseUrl: string;
  chaosEnabled: boolean;
  demoMode: boolean;
  logLevel: string;
}

/**
 * Configuration comes from the environment only (12-factor). The defaults are the
 * development values of the compose stack; nothing here is a production secret.
 */
export function loadConfig(service: string, defaultPort: number, opts: { database?: boolean } = {}): KernelConfig {
  const hostname = os.hostname().slice(0, 12);
  const s3Url = new URL(env('S3_ENDPOINT', 'http://localhost:8333'));
  return {
    service,
    instance: `${service}@${hostname}:${process.pid}:${bootId}`,
    role: env('ROLE', 'all') as RuntimeRole,
    port: envInt('PORT', defaultPort),
    databaseUrl: opts.database === false ? null : env('DATABASE_URL', `postgres://svc_${service}:svc_${service}@localhost:5432/${service}`),
    redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
    amqpUrl: env('AMQP_URL', 'amqp://ph:ph@localhost:5672'),
    s3: {
      endPoint: s3Url.hostname,
      port: Number(s3Url.port || (s3Url.protocol === 'https:' ? 443 : 80)),
      useSSL: s3Url.protocol === 'https:',
      accessKey: env('S3_ACCESS_KEY', 'ph-access'),
      secretKey: env('S3_SECRET_KEY', 'ph-secret-key'),
      region: env('S3_REGION', 'us-east-1'),
    },
    jwtSecret: env('JWT_SECRET', 'dev-only-jwt-secret-change-me'),
    serviceToken: env('SERVICE_TOKEN', 'dev-only-service-token'),
    qrSecret: env('QR_SECRET', 'dev-only-qr-secret'),
    webhookSecret: env('WEBHOOK_SECRET', 'dev-only-webhook-secret'),
    publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:8080').replace(/\/$/, ''),
    chaosEnabled: envBool('CHAOS_ENABLED', false),
    demoMode: envBool('DEMO_MODE', false),
    logLevel: env('LOG_LEVEL', 'info'),
  };
}

const DEV_SECRETS: Array<[name: string, pick: (c: KernelConfig) => string, dev: string]> = [
  ['JWT_SECRET', (c) => c.jwtSecret, 'dev-only-jwt-secret-change-me'],
  ['SERVICE_TOKEN', (c) => c.serviceToken, 'dev-only-service-token'],
  ['QR_SECRET', (c) => c.qrSecret, 'dev-only-qr-secret'],
  ['WEBHOOK_SECRET', (c) => c.webhookSecret, 'dev-only-webhook-secret'],
];

/**
 * Outside demo mode (DEMO_MODE off, the production setting) a process must not run on the published development secrets: anyone who
 * has read the repository could sign an administrator's token or forge an admit card. The defaults exist so that a fresh clone starts
 * with one command; a real installation sets its own (openssl rand -hex 32). Returns what is wrong, empty when the configuration is acceptable.
 */
export function productionConfigProblems(cfg: KernelConfig): string[] {
  if (cfg.demoMode) return [];
  const problems: string[] = [];
  for (const [name, pick, dev] of DEV_SECRETS) {
    const value = pick(cfg);
    if (value === dev) problems.push(`${name} is still the development value`);
    else if (value.length < 16) problems.push(`${name} is shorter than 16 characters`);
  }
  return problems;
}
