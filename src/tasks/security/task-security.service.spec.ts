import { DataSource } from 'typeorm';
import { TaskSecurityService, type TaskActor } from './task-security.service';

describe('TaskSecurityService department visibility', () => {
  const actor: TaskActor = {
    id: 'user-id',
    organizationId: 'organization-id',
    departmentId: 'department-id',
    roles: ['LANH_DAO_PHONG'],
  };

  it('allows LANH_DAO_PHONG to view tasks in their own department', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1 }]);
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.canViewDepartment(actor, actor.departmentId)).resolves.toBe(true);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining("r.code = 'LANH_DAO_PHONG'"), [actor.id]);
  });

  it('does not grant department visibility outside the user department', async () => {
    const query = vi.fn();
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.canViewDepartment(actor, 'another-department')).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('resolves role membership from active database records', async () => {
    const query = vi.fn().mockResolvedValue([{ id: 1 }]);
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.hasAnyRole(actor, ['QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN'])).resolves.toBe(true);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('r.is_active = TRUE AND u.is_active = TRUE'),
      [actor.id, ['QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN']],
    );
  });
});

describe('TaskSecurityService task delete permission overrides', () => {
  const actor: TaskActor = {
    id: 'user-id',
    organizationId: 'organization-id',
    departmentId: null,
    roles: [],
  };

  it('grants TASK_DELETE when an explicit override enables it', async () => {
    const query = vi.fn().mockResolvedValue([{ enabled: true }]);
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.requirePermission(actor, 'TASK_DELETE')).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledWith(
      'SELECT enabled FROM public.user_task_delete_permission_overrides WHERE user_id=$1',
      [actor.id],
    );
  });

  it('denies TASK_DELETE when an explicit override disables an inherited permission', async () => {
    const query = vi.fn().mockResolvedValue([{ enabled: false }]);
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.requirePermission(actor, 'TASK_DELETE')).rejects.toThrow('Thiếu quyền TASK_DELETE');
    expect(query).toHaveBeenCalledOnce();
  });

  it('falls back to role permissions when no explicit override exists', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1 }]);
    const service = new TaskSecurityService({ query } as unknown as DataSource);

    await expect(service.requirePermission(actor, 'TASK_DELETE')).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0]).toContain('p.code=$2');
  });
});
