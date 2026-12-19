import { applyDecorators } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';

/** OpenAPI headers of a session-only mutation: its exact Origin and its CSRF proof. */
export function SessionHeaders(): MethodDecorator {
  return applyDecorators(
    ApiHeader({ name: 'Origin', required: true, description: 'Exact API origin.' }),
    ApiHeader({
      name: 'X-Shipkeep-CSRF',
      required: true,
      description: 'Session-bound CSRF proof.',
    }),
  );
}
