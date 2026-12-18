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
import { MAX_LOG_RESULTS, MAX_LOG_TEXT } from '../domain/logs';

/** A time the server cannot read in its own time zone. */
const WITH_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/;
/** A line key as a cursor gives it (#666): a whole number, which the domain bounds. */
const LINE_KEY_PATTERN = '^(?:0|[1-9]\\d{0,15})$';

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
    pattern: LINE_KEY_PATTERN,
    description:
      "Reading forward from `from`: the key of the last line read at exactly `from`, as the last answer's `next` gave it (#666). The read goes on after it.",
  })
  @IsOptional()
  @Matches(new RegExp(LINE_KEY_PATTERN), { message: 'key is a whole number, as next gave it' })
  key?: string;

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

/** Where a forward read goes on (#602, #666). */
export class LogCursorDto {
  @ApiProperty({
    format: 'date-time',
    description: 'The time of the last line read: the next `from`.',
  })
  from!: string;
  @ApiProperty({
    required: false,
    pattern: LINE_KEY_PATTERN,
    description:
      "The key of the last line read: the next `key`. Absent when the next read starts at `from` itself, that time's lines included: after an answer that ended on lines stored before keys, which it left out. `0` after a burst of such lines larger than a page: the next read goes on with that time's keyed lines.",
  })
  key?: string;
}

/** Lines that were not kept (ADR 0037). */
export class LogGapDto {
  @ApiProperty({ format: 'date-time' }) from!: string;
  @ApiProperty({ format: 'date-time' }) until!: string;
}

export class LogsDto {
  @ApiProperty({ description: 'False when this installation keeps no logs.' }) kept!: boolean;
  @ApiProperty({
    type: LogGapDto,
    required: false,
    description:
      'Lines of the period searched that were not kept: the organization had reached its log volume of the day, from `from` until that UTC day ended (`until`).',
  })
  notKept?: LogGapDto;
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
    ...(answer.notKept
      ? {
          notKept: {
            from: answer.notKept.from.toISOString(),
            until: answer.notKept.until.toISOString(),
          },
        }
      : {}),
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
    pattern: LINE_KEY_PATTERN,
    description:
      "Reading forward from `from`: the key of the last line read at exactly `from`, as the last answer's `next` gave it (#666). The read goes on after it.",
  })
  @IsOptional()
  @Matches(new RegExp(LINE_KEY_PATTERN), { message: 'key is a whole number, as next gave it' })
  key?: string;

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
  readonly next?: { readonly from: string; readonly key?: string | undefined } | undefined;
}): ActionOutputDto {
  return {
    kept: answer.kept,
    lines: answer.lines.map((line) => ({ ...line })),
    ...(answer.next ? { next: { ...answer.next } } : {}),
  };
}
