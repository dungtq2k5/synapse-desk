import { Logger } from '@nestjs/common';
import { of, throwError, type Observable } from 'rxjs';
import { assertResolves, listOrganizationTimezones } from './auth-reference';
import type { OrganizationServiceClient } from './generated/synapsedesk/auth/organization';

/** A wire error: an Error carrying a gRPC status code. */
const grpcError = (code: number) => Object.assign(new Error('peer'), { code });

describe('assertResolves', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it("**an id auth doesn't know is the caller's mistake**; anything else is auth being down", async () => {
    await expect(
      assertResolves(
        () => Promise.reject(grpcError(5)),
        'No such department',
        'a department',
      ),
    ).rejects.toMatchObject({
      error: { code: 3, message: 'No such department' },
    });
    await expect(
      assertResolves(
        () => Promise.reject(grpcError(14)),
        'No such department',
        'a department',
      ),
    ).rejects.toMatchObject({ error: expect.objectContaining({ code: 14 }) });
    await expect(
      assertResolves(
        () => Promise.resolve(),
        'No such department',
        'a department',
      ),
    ).resolves.toBeUndefined();
  });
});

describe('listOrganizationTimezones', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  const answering = (answer: Observable<unknown>) => {
    const listOrganizationTimezones = jest.fn().mockReturnValue(answer);
    return {
      client: {
        listOrganizationTimezones,
      } as unknown as OrganizationServiceClient,
      listOrganizationTimezones,
    };
  };

  it('maps each tenant to its timezone, leaving out a tenant without one', async () => {
    const { client } = answering(
      of({
        items: [
          { organizationId: 'org-a', timezone: 'Asia/Ho_Chi_Minh' },
          { organizationId: 'org-b', timezone: '' },
        ],
      }),
    );

    expect(await listOrganizationTimezones(client, ['org-a', 'org-b'])).toEqual(
      new Map([['org-a', 'Asia/Ho_Chi_Minh']]),
    );
  });

  it('asks nothing for no tenants', async () => {
    const { client, listOrganizationTimezones: call } = answering(
      of({ items: [] }),
    );

    expect(await listOrganizationTimezones(client, [])).toEqual(new Map());
    expect(call).not.toHaveBeenCalled();
  });

  it('**a failed call is UNAVAILABLE**, never an empty map that would bucket every tenant in UTC', async () => {
    const { client } = answering(throwError(() => grpcError(14)));

    await expect(
      listOrganizationTimezones(client, ['org-a']),
    ).rejects.toMatchObject({
      error: { code: 14, message: 'Could not resolve the tenants’ time zones' },
    });
  });
});
