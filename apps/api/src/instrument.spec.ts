import type { ErrorEvent } from '@sentry/nestjs';
import { maskNumbers, reportError, scrubEvent } from './instrument';

describe('error tracking', () => {
  it('masks phone numbers', () => {
    expect(
      maskNumbers('Could not send to +260971234567 or 260 97 123 4567'),
    ).toBe('Could not send to [number] or [number]');
    expect(maskNumbers('Meta API 500 after 3 attempts')).toBe(
      'Meta API 500 after 3 attempts',
    );
    expect(maskNumbers('closed 2026-12-01')).toBe('closed 2026-12-01');
  });

  it('strips request details and people from events', () => {
    const event = scrubEvent({
      type: undefined,
      message: 'failed for +260971234567',
      user: { id: 'someone' },
      request: {
        url: 'https://api.example/api/x?phone=260971234567',
        data: '{"text":"customer NRC"}',
        headers: { authorization: 'Bearer secret' },
        cookies: { session: 'x' },
        query_string: 'phone=260971234567',
      },
      exception: { values: [{ type: 'Error', value: 'blocked 260971234567' }] },
      breadcrumbs: [{ message: 'sent to +260971234567' }],
    });
    expect(event.user).toBeUndefined();
    expect(event.request).toEqual({
      url: 'https://api.example/api/x?phone=[number]',
    });
    expect(event.message).toBe('failed for [number]');
    expect(event.exception?.values?.[0].value).toBe('blocked [number]');
    expect(event.breadcrumbs?.[0].message).toBe('sent to [number]');
  });

  it('does nothing without SENTRY_DSN', () => {
    expect(() => reportError(new Error('x'), 'test')).not.toThrow();
  });
});
