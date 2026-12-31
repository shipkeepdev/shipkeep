import type { components } from '../gen/openapi.js';

export type AuditEventDto = components['schemas']['AuditEventDto'];

/** Error thrown when an audit NDJSON export contains invalid JSON or a non-object entry. */
export class AuditExportParseError extends SyntaxError {
  readonly line: number;

  constructor(line: number, message: string) {
    super(message);
    this.name = 'AuditExportParseError';
    this.line = line;
  }
}

/**
 * Parses an `application/x-ndjson` response body from `/audit-events/export`
 * into an ordered array of audit events. Ignores a single trailing newline and
 * throws `AuditExportParseError` on invalid JSON lines or non-object entries.
 */
export function parseAuditExport(text: string): AuditEventDto[] {
  const withoutTrailingNewline = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;

  if (withoutTrailingNewline === '') return [];

  return withoutTrailingNewline.split(/\r?\n/).map((line, index) => {
    const lineNumber = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AuditExportParseError(
        lineNumber,
        `Invalid JSON on audit export line ${String(lineNumber)}: ${reason}`,
      );
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new AuditExportParseError(
        lineNumber,
        `Invalid audit export entry on line ${String(lineNumber)}: expected a JSON object`,
      );
    }
    return parsed as AuditEventDto;
  });
}
