import { Controller, Get, Module } from '@nestjs/common';
import { Public } from '../identity/index.js';

@Controller('health')
class HealthController {
  @Public()
  @Get()
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
