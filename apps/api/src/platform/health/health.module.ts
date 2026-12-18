import { Module } from '@nestjs/common';

import { ComponentHealth } from './component-health';
import { HealthController } from './health.controller';

@Module({
  controllers: [HealthController],
  providers: [ComponentHealth],
})
export class HealthModule {}
