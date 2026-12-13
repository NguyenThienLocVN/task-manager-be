import { ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { TaskSecurityService, type TaskActor } from './security/task-security.service';
import { TaskDeletePermissionsController } from './task-delete-permissions.controller';
import { TaskDeletePermissionsService } from './task-delete-permissions.service';

describe('TaskDeletePermissionsController', () => {
  const actor: TaskActor = {
    id: 'admin-id',
    organizationId: 'organization-id',
    departmentId: null,
    roles: ['ADMIN'],
  };
  const user = {} as AuthUser;

  it('allows only ADMIN to manage per-user delete permissions', async () => {
    const list = vi.fn().mockResolvedValue([]);
    const security = {
      actor: vi.fn().mockResolvedValue(actor),
      hasAnyRole: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const controller = new TaskDeletePermissionsController(
      { list } as unknown as TaskDeletePermissionsService,
      security,
    );

    await expect(controller.list(user)).rejects.toBeInstanceOf(ForbiddenException);
    expect(list).not.toHaveBeenCalled();
    expect(security.hasAnyRole).toHaveBeenCalledWith(actor, ['ADMIN']);
  });

  it('passes the target user and enabled state to the permission service', async () => {
    const set = vi.fn().mockResolvedValue({ hasTaskDeletePermission: true });
    const security = {
      actor: vi.fn().mockResolvedValue(actor),
      hasAnyRole: vi.fn().mockResolvedValue(true),
    } as unknown as TaskSecurityService;
    const controller = new TaskDeletePermissionsController(
      { set } as unknown as TaskDeletePermissionsService,
      security,
    );

    await expect(controller.set(user, 'target-user', { enabled: true })).resolves.toEqual({
      hasTaskDeletePermission: true,
    });
    expect(set).toHaveBeenCalledWith(actor, 'target-user', true);
  });
});
