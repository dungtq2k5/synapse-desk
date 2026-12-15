import { of, throwError } from 'rxjs';
import type { ClientGrpc } from '@nestjs/microservices';
import { toNotificationRecipient } from './auth-reference.mapper';
import { AuthReferenceService } from './auth-reference.service';

describe('the auth reference', () => {
  it('**reads a holder’s absent quiet hours and zone as null**, and keeps the rest', () => {
    expect(
      toNotificationRecipient({
        userId: 'u1',
        email: 'a@x.test',
        fullName: 'Ada',
      }),
    ).toEqual({
      userId: 'u1',
      email: 'a@x.test',
      fullName: 'Ada',
      quietHoursStart: null,
      quietHoursEnd: null,
      timezone: null,
    });
    expect(
      toNotificationRecipient({
        userId: 'u1',
        email: 'a@x.test',
        fullName: 'Ada',
        quietHoursStart: '22:00',
        quietHoursEnd: '07:00',
        timezone: 'Asia/Ho_Chi_Minh',
      }),
    ).toMatchObject({
      quietHoursStart: '22:00',
      quietHoursEnd: '07:00',
      timezone: 'Asia/Ho_Chi_Minh',
    });
  });

  describe('AuthReferenceService', () => {
    const holder = { userId: 'u1', email: 'a@x.test', fullName: 'Ada' };
    const service = (users: object) => {
      const reference = new AuthReferenceService({
        getService: () => users,
      } as unknown as ClientGrpc);
      reference.onModuleInit();
      return reference;
    };

    it('**asks for the holders of a permission in a department, as the system, and maps them**', async () => {
      const listPermissionHolders = jest.fn(() => of({ items: [holder] }));

      await expect(
        service({ listPermissionHolders }).listPermissionHolders(
          'o1',
          'department.read',
          'd1',
        ),
      ).resolves.toEqual([
        expect.objectContaining({ userId: 'u1', timezone: null }),
      ]);
      expect(listPermissionHolders).toHaveBeenCalledWith(
        {
          organizationId: 'o1',
          permissionCode: 'department.read',
          departmentId: 'd1',
        },
        expect.anything(),
      );
    });

    it('**asks for named, active users with the notification projection**', async () => {
      const listUsersByIds = jest.fn(() => of({ items: [holder] }));

      await service({ listUsersByIds }).listUsersByIds('o1', ['u1']);

      expect(listUsersByIds).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'o1',
          userIds: ['u1'],
          includeInactive: false,
        }),
        expect.anything(),
      );
    });

    it('**throws, naming the tenant, when auth cannot be reached**', async () => {
      const down = () => throwError(() => new Error('14 UNAVAILABLE'));
      const reference = service({
        listPermissionHolders: down,
        listUsersByIds: down,
      });

      const cause = expect.objectContaining({ message: '14 UNAVAILABLE' });
      await expect(
        reference.listPermissionHolders('o1', 'department.read'),
      ).rejects.toMatchObject({
        message: expect.stringContaining(
          "Could not resolve 'department.read' holders for o1",
        ),
        cause,
      });
      await expect(
        reference.listUsersByIds('o1', ['u1']),
      ).rejects.toMatchObject({
        cause,
      });
      await expect(
        reference.listUsersByIds('o1', ['u1', 'u2']),
      ).rejects.toThrow('Could not resolve 2 recipient(s) for o1');
    });
  });
});
