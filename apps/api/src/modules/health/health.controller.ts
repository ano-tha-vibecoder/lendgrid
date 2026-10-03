import { Controller, Get, Inject, Module, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { DATABASE, type Database } from '../../common/database.js';
import { REDIS } from '../../common/redis.js';
import { Public } from '../identity/index.js';

type Check = 'ok' | 'fail' | 'skipped';

const within = <T>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())]);

@Controller('health')
class HealthController {
  constructor(
    @Inject(DATABASE) private readonly database: Database,
    @Inject(REDIS) private readonly redis: Redis | null,
  ) {}

  /** Liveness: the process is up. Never touches dependencies, so a DB outage does not restart every pod. */
  @Public()
  @Get()
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Readiness: Postgres and Redis answer. A load balancer stops routing here while this is 503. */
  @Public()
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ok' | 'unavailable'; checks: Record<string, Check> }> {
    const probe = async (fn: () => Promise<unknown>): Promise<Check> => {
      try {
        await within(2000, fn());
        return 'ok';
      } catch {
        return 'fail';
      }
    };
    const redis = this.redis;
    const checks: Record<string, Check> = {
      database: await probe(() => this.database.ping()),
      redis: redis ? await probe(() => redis.ping()) : 'skipped',
    };
    const ok = Object.values(checks).every((c) => c !== 'fail');
    res.status(ok ? 200 : 503).setHeader('Cache-Control', 'no-store');
    return { status: ok ? 'ok' : 'unavailable', checks };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
