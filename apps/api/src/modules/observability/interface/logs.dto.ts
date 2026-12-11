import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import type { LogsAnswer } from '../application/logs-queries';
import type { OutputLine } from '../domain/logs';
import { MAX_LOG_AFTER, MAX_LOG_RESULTS, MAX_LOG_TEXT } from '../domain/logs';

/** A time the server cannot read in its own time zone. */
const WITH_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/;

export class LogsQueryDto {
  @ApiProperty({
    required: false,
    maxLength: MAX_LOG_TEXT,
    description: 'Text the lines contain, matched with its case.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_LOG_TEXT)
  text?: string;

  @ApiProperty({ required: false, enum: ['stdout', 'stderr'] })
  @IsOptional()
  @IsIn(['stdout', 'stderr'])
  stream?: 'stdout' | 'stderr';

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 0,
    maximum: 999,
    description: 'The replica, numbered from 0.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  instance?: number;

  @ApiProperty({
    required: false,
    format: 'date-time',
    description: 'One hour ago by default. With its offset (`Z` or `±hh:mm`).',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(WITH_OFFSET, { message: 'from must end with Z or an offset' })
  from?: string;

  @ApiProperty({
    required: false,
    format: 'date-time',
    description: 'Now by default. With its offset (`Z` or `±hh:mm`).',
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(WITH_OFFSET, { message: 'to must end with Z or an offset' })
  to?: string;

  @ApiProperty({
    required: false,
    enum: ['newest', 'oldest'],
    description:
      '`newest` first by default. A live view reads `oldest` first from its last line, and again at once while an answer is full, so that no line is skipped.',
  })
  @IsOptional()
  @IsIn(['newest', 'oldest'])
  order?: 'newest' | 'oldest';

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 0,
    maximum: MAX_LOG_AFTER,
    description:
      "Reading forward from `from`: how many lines at exactly `from` the reader already has, as the last answer's `next` gave it (#602). They are skipped.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_LOG_AFTER)
  after?: number;

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 1,
    maximum: MAX_LOG_RESULTS,
    default: 200,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LOG_RESULTS)
  limit?: number;
}

export class LogLineDto {
  @ApiProperty({ format: 'date-time' }) time!: string;
  @ApiProperty({ enum: ['stdout', 'stderr'] }) stream!: 'stdout' | 'stderr';
  @ApiProperty({ type: 'integer', description: 'The replica.' }) instance!: number;
  @ApiProperty({ description: 'The line as the application wrote it, its secrets redacted.' })
  line!: string;
  @ApiProperty({ description: 'The line was longer than 16 KiB and was cut.' }) truncated!: boolean;
}

/** Where a forward read goes on (#602). */
export class LogCursorDto {
  @ApiProperty({
    format: 'date-time',
    description: 'The time of the last line read: the next `from`.',
  })
  from!: string;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: MAX_LOG_AFTER,
    description: 'How many lines at that time were read: the next `after`.',
  })
  after!: number;
}

export class LogsDto {
  @ApiProperty({ description: 'False when this installation keeps no logs.' }) kept!: boolean;
  @ApiProperty({ type: [LogLineDto], description: 'Newest first.' }) lines!: LogLineDto[];
  @ApiProperty({
    type: LogCursorDto,
    required: false,
    description:
      'Reading forward (`order=oldest`): where the next read goes on, given when this answer was full. Absent, nothing more is there yet.',
  })
  next?: LogCursorDto;
}

export function logsDto(answer: LogsAnswer): LogsDto {
  return {
    kept: answer.kept,
    lines: answer.lines.map((line) => ({ ...line })),
    ...(answer.next ? { next: { ...answer.next } } : {}),
  };
}

export class ActionOutputQueryDto {
  @ApiProperty({
    required: false,
    format: 'date-time',
    description:
      "The start of the deployment by default. A live view reads again from its last line's time, and again at once while an answer is full. With its offset (`Z` or `±hh:mm`).",
  })
  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(WITH_OFFSET, { message: 'from must end with Z or an offset' })
  from?: string;

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 0,
    maximum: MAX_LOG_AFTER,
    description:
      "Reading forward from `from`: how many lines at exactly `from` the reader already has, as the last answer's `next` gave it (#602). They are skipped.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(MAX_LOG_AFTER)
  after?: number;

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 1,
    maximum: MAX_LOG_RESULTS,
    default: MAX_LOG_RESULTS,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_LOG_RESULTS)
  limit?: number;
}

export class OutputLineDto {
  @ApiProperty({ format: 'date-time' }) time!: string;
  @ApiProperty({
    description: 'The line as the builder or the release command wrote it, its secrets redacted.',
  })
  line!: string;
  @ApiProperty({ description: 'The line was longer than 16 KiB and was cut.' }) truncated!: boolean;
}

export class ActionOutputDto {
  @ApiProperty({ description: 'False when this installation keeps no logs.' }) kept!: boolean;
  @ApiProperty({ type: [OutputLineDto], description: 'Oldest first.' }) lines!: OutputLineDto[];
  @ApiProperty({
    type: LogCursorDto,
    required: false,
    description:
      'Where the next read goes on, given when this answer was full. Absent, nothing more is there yet.',
  })
  next?: LogCursorDto;
}

export function actionOutputDto(answer: {
  readonly kept: boolean;
  readonly lines: readonly OutputLine[];
  readonly next?: { readonly from: string; readonly after: number } | undefined;
}): ActionOutputDto {
  return {
    kept: answer.kept,
    lines: answer.lines.map((line) => ({ ...line })),
    ...(answer.next ? { next: { ...answer.next } } : {}),
  };
}
