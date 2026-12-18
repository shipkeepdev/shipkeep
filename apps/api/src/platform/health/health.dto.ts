import { ApiProperty } from '@nestjs/swagger';

export class HealthDto {
  @ApiProperty({ enum: ['ok'] })
  status!: 'ok';

  @ApiProperty({ example: '0.1.0' })
  version!: string;
}

export class ReadinessChecksDto {
  @ApiProperty({ enum: ['ok'] })
  database!: 'ok';
}

export class ReadinessDto {
  @ApiProperty({ enum: ['ok'] })
  status!: 'ok';

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;
}

const STATES = ['ok', 'failing'] as const;

/** One state per dependency, nothing more: no version, address or error text (ADR 0037). */
export class ComponentStatesDto {
  @ApiProperty({ enum: STATES, description: 'PostgreSQL answers.' })
  database!: 'ok' | 'failing';

  @ApiProperty({
    enum: STATES,
    description: 'No job has waited more than five minutes past its time.',
  })
  jobQueue!: 'ok' | 'failing';

  @ApiProperty({ enum: STATES, description: "The registry's API answers." })
  registry!: 'ok' | 'failing';

  @ApiProperty({ enum: STATES, description: 'VictoriaLogs answers.' })
  victoriaLogs!: 'ok' | 'failing';

  @ApiProperty({ enum: STATES, description: 'VictoriaMetrics answers.' })
  victoriaMetrics!: 'ok' | 'failing';

  @ApiProperty({ enum: STATES, description: 'The agent gateway accepts connections.' })
  agentGateway!: 'ok' | 'failing';
}

export class ComponentHealthDto {
  @ApiProperty({ enum: STATES, description: '`failing` when any component is.' })
  status!: 'ok' | 'failing';

  @ApiProperty({ type: ComponentStatesDto })
  components!: ComponentStatesDto;
}
