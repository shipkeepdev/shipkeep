import { ApiProperty } from '@nestjs/swagger';

import {
  RESTORE_TEST_REASONS,
  RESTORE_TEST_STATES,
  type RestoreTest,
  testReasonText,
} from '../domain/restore-test';

/** A backup restored into a scratch database, to see that it comes back (ADR 0038, section 7). */
export class RestoreTestDto {
  @ApiProperty({ format: 'uuid' }) backupId!: string;
  @ApiProperty({
    enum: RESTORE_TEST_STATES,
    description:
      'running. passed: the backup came back whole. failed: it would not, as things are. skipped: the test did not run, or not to its end, and says nothing of the backup.',
  })
  state!: string;
  @ApiProperty({
    enum: RESTORE_TEST_REASONS,
    nullable: true,
    type: String,
    description: 'Why it failed or was skipped. Null otherwise.',
  })
  reason!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'The reason in words.' })
  message!: string | null;
  @ApiProperty({
    type: 'integer',
    format: 'int64',
    nullable: true,
    description:
      'The tables recorded with the backup. Null when its server could not count them, as when they changed meanwhile: a test that passed compared nothing then.',
  })
  expectedTables!: number | null;
  @ApiProperty({
    type: 'integer',
    format: 'int64',
    nullable: true,
    description: 'The tables of the restored data. Null until they are counted.',
  })
  foundTables!: number | null;
  @ApiProperty({
    description:
      'It ended, and what it made is still on the server, which keeps its room: it goes as soon as the server answers.',
  })
  clearing!: boolean;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) endedAt!: string | null;
}

export function restoreTestDto(test: RestoreTest): RestoreTestDto {
  const { backupId, state, reason, expectedTables, foundTables } = test;
  return {
    backupId,
    state,
    reason,
    message: reason && testReasonText(reason),
    expectedTables,
    foundTables,
    clearing: test.endedAt !== null && test.clearedAt === null,
    startedAt: test.createdAt.toISOString(),
    endedAt: test.endedAt?.toISOString() ?? null,
  };
}
