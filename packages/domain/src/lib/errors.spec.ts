import {
  ConflictError,
  InvalidInputError,
  isDomainError,
  NotFoundError,
  RateLimitedError,
} from './errors.js';

describe('domain errors', () => {
  it('carry a kind, a code and a message', () => {
    const error = new InvalidInputError('name_invalid', 'name must be lowercase', {
      field: 'name',
    });
    expect(error.kind).toBe('invalid');
    expect(error.code).toBe('name_invalid');
    expect(error.message).toBe('name must be lowercase');
    expect(error.details).toEqual({ field: 'name' });
    expect(error.name).toBe('InvalidInputError');
    expect(error).toBeInstanceOf(Error);
  });

  it('derive not-found codes from the resource name', () => {
    const error = new NotFoundError('application', { id: 'app_1' });
    expect(error.kind).toBe('not_found');
    expect(error.code).toBe('application_not_found');
    expect(error.message).toBe('application not found');
  });

  it('are recognised by the type guard', () => {
    expect(isDomainError(new ConflictError('slug_taken', 'slug already in use'))).toBe(true);
    expect(isDomainError(new Error('plain'))).toBe(false);
    expect(isDomainError(null)).toBe(false);
  });

  it('say when a rate limit lets the caller ask again, never sooner than a second', () => {
    const error = new RateLimitedError('Too many organizations.', 12.2, { quota: 'organizations' });
    expect(error.kind).toBe('rate_limited');
    expect(error.code).toBe('rate_limited');
    expect(error.retryAfterSeconds).toBe(13);
    expect(error.details).toEqual({ quota: 'organizations', retryAfterSeconds: 13 });
    expect(new RateLimitedError('x', 0).retryAfterSeconds).toBe(1);
    expect(new RateLimitedError('x', -5).retryAfterSeconds).toBe(1);
    expect(new RateLimitedError('x', Number.NaN).retryAfterSeconds).toBe(1);
  });
});
