import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { OrganizationsService } from './organizations.service';

describe('an organization whose status this version does not know', () => {
  const service = () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: 'org-1',
      status: 'ARCHIVED',
    });
    const count = jest.fn().mockResolvedValue(1);
    const prisma = {
      scoped: () => ({
        organization: { findFirst },
        department: { count },
        user: { count },
      }),
    };
    return new OrganizationsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  };
  const context = { organizationId: 'org-1' } as never;

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['reading the checklist', () => service().getOnboarding(context)],
    ['finishing setup', () => service().completeOnboarding({}, context)],
  ])(
    '**%s is refused as a 502 without the value, which the log has**',
    async (_, call) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => {});

      await expect(call()).rejects.toMatchObject({
        error: {
          code: status.UNAVAILABLE,
          message:
            "[http:502] This workspace's status can't be read. Contact support",
        },
      });
      expect(error).toHaveBeenCalledWith(
        'Organization org-1 has a status this version doesn\'t know: "ARCHIVED"',
      );
    },
  );
});
