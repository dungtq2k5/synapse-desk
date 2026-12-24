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
  const words = "Unknown organization org-1 status 'ARCHIVED'";

  it('**fails reading the checklist, naming the row and the value**', async () => {
    await expect(service().getOnboarding(context)).rejects.toThrow(words);
  });

  it('**fails finishing setup, rather than reading as already done**', async () => {
    await expect(service().completeOnboarding({}, context)).rejects.toThrow(
      words,
    );
  });
});
