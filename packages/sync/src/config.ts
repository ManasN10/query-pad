import { resolve } from 'node:path';
import type { FaultPoint } from './room.ts';

export interface Config {
  port: number;
  host: string;
  databaseUrl: string;
  redisUrl: string;
  sessionSecret: string;
  allowDevLogin: boolean;
  production: boolean;
  github: { clientId: string; clientSecret: string; site: string; api: string } | null;
  publicUrl: string | null;
  dataDir: string;
  webDir: string;
  /** Used only by the crash tests: kill this process at an exact point in the save path. */
  crashAt: { point: FaultPoint; batch: number } | null;
}

const root = resolve(import.meta.dirname, '../../..');

export function readConfig(env: NodeJS.ProcessEnv): Config {
  const production = env.NODE_ENV === 'production';
  const allowDevLogin = env.ALLOW_DEV_LOGIN ? env.ALLOW_DEV_LOGIN === 'true' : !production;
  if (production && allowDevLogin) {
    throw new Error('ALLOW_DEV_LOGIN must not be on in production. Anyone could sign in as anyone.');
  }
  const sessionSecret = env.SESSION_SECRET ?? '';
  if (sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must have at least 32 characters. Run `make setup` to create one.');
  }
  const crash = production ? null : /^(before-save|after-save|after-ack):(\d+)$/.exec(env.CRASH_AT ?? '');
  return {
    port: Number(env.PORT || 22301),
    host: env.HOST || '127.0.0.1',
    databaseUrl: env.DATABASE_URL || 'postgres://pad:pad@127.0.0.1:22310/pad',
    redisUrl: env.REDIS_URL || 'redis://127.0.0.1:22311',
    sessionSecret,
    allowDevLogin,
    production,
    github:
      env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
        ? {
            clientId: env.GITHUB_CLIENT_ID,
            clientSecret: env.GITHUB_CLIENT_SECRET,
            site: 'https://github.com',
            api: 'https://api.github.com',
          }
        : null,
    publicUrl: env.PUBLIC_URL || null,
    dataDir: resolve(env.DATA_DIR || resolve(root, 'var')),
    webDir: resolve(root, 'packages/web/dist'),
    crashAt: crash ? { point: crash[1] as FaultPoint, batch: Number(crash[2]) } : null,
  };
}
