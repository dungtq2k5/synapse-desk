import type { Request } from 'express';
import { routeOf, UNMATCHED_ROUTE } from './http-metrics.middleware';

describe('routeOf', () => {
  const request = (route: unknown, baseUrl = '/api/v1') =>
    ({ route, baseUrl }) as unknown as Request;

  it('names the template a handler matched', () => {
    expect(
      routeOf(request({ path: '/tickets/:id', methods: { get: true } }), 200),
    ).toBe('/api/v1/tickets/:id');
  });

  it('counts Nest’s own 404 under the prefix (an `all()` route) as unmatched', () => {
    expect(
      routeOf(request({ path: '*path', methods: { _all: true } }), 404),
    ).toBe(UNMATCHED_ROUTE);
  });
});
