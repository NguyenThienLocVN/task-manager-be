import { DataSource } from 'typeorm';
import type { TaskActor } from './security/task-security.service';
import { TaskDeletePermissionsService } from './task-delete-permissions.service';

describe('TaskDeletePermissionsService', () => {
  const actor: TaskActor = {
    id: 'admin-id',
    organizationId: 'organization-id',
    departmentId: null,
    roles: ['ADMIN'],
  };

  it('lists permission overrides only for the actor organization', async () => {
    const query = vi.fn().mockResolvedValue([]);
    const service = new TaskDeletePermissionsService({ query } as unknown as DataSource);

    await service.list(actor);

    expect(query.mock.calls[0][0]).toContain('COALESCE(permission_override.enabled, inherited.has_permission, FALSE)');
    expect(query.mock.calls[0][0]).toContain('WHERE u.organization_id=$1');
    expect(query.mock.calls[0][1]).toEqual([actor.organizationId]);
  });

  it('sets an override only for a user in the actor organization and returns effective access', async () => {
    const permission = {
      userId: 'target-user',
      rolePermission: false,
      override: true,
      hasTaskDeletePermission: true,
    };
    const query = vi.fn()
      .mockResolvedValueOnce([{ user_id: 'target-user' }])
      .mockResolvedValueOnce([permission]);
    const service = new TaskDeletePermissionsService({ query } as unknown as DataSource);

    await expect(service.set(actor, 'target-user', true)).resolves.toEqual(permission);
    expect(query.mock.calls[0][0]).toContain('ON CONFLICT (user_id) DO UPDATE');
    expect(query.mock.calls[0][0]).toContain('u.organization_id=$2');
    expect(query.mock.calls[0][1]).toEqual(['target-user', actor.organizationId, true, actor.id]);
    expect(query.mock.calls[1][1]).toEqual([actor.organizationId, 'target-user']);
  });

  it('rejects attempts to set permission for users outside the actor organization', async () => {
    const query = vi.fn().mockResolvedValue([]);
    const service = new TaskDeletePermissionsService({ query } as unknown as DataSource);

    await expect(service.set(actor, 'other-user', true)).rejects.toThrow('Không tìm thấy người dùng trong cơ quan');
    expect(query).toHaveBeenCalledOnce();
  });
});
