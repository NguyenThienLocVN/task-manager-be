import { DataSource } from 'typeorm';
import { TaskSecurityService, type TaskActor } from './security/task-security.service';
import { TasksService } from './tasks.service';
import { MailService } from '../mail/mail.service';

describe('TasksService', () => {
  const actor: TaskActor = {
    id: 'user-id',
    organizationId: 'organization-id',
    departmentId: 'department-id',
    roles: ['LANH_DAO_PHONG'],
  };
  const createService = (db: DataSource, security: TaskSecurityService) =>
    new TasksService(db, security, {
      sendTaskReminder: vi.fn().mockResolvedValue(undefined),
    } as unknown as MailService);

  it('sends reminders to the active responsible user with task details', async () => {
    const task = {
      id: 'task-id',
      organization_id: actor.organizationId,
      department_id: actor.departmentId,
      created_by: actor.id,
      responsible_user_id: 'recipient-id',
      title: 'Công việc',
      description: 'Mô tả',
      due_date: new Date('2026-11-08T00:00:00.000Z'),
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const query = vi.fn().mockResolvedValue([{ email: 'user@example.com' }]);
    const db = { manager: { query: managerQuery }, query } as unknown as DataSource;
    const security = {
      canViewDepartment: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const sendTaskReminder = vi.fn().mockResolvedValue(undefined);
    const service = new TasksService(db, security, { sendTaskReminder } as unknown as MailService);

    await expect(service.sendReminder(actor, task.id)).resolves.toEqual({ sent: true });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('is_active=true'),
      ['recipient-id', actor.organizationId],
    );
    expect(sendTaskReminder).toHaveBeenCalledWith('user@example.com', {
      id: 'task-id',
      title: 'Công việc',
      description: 'Mô tả',
      dueDate: '2026-11-08T00:00:00.000Z',
    });
    const historyInsert = query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO public.task_history'),
    );
    expect(historyInsert?.[1]).toEqual([
      task.id,
      actor.id,
      JSON.stringify({ status: 'SUCCESS', recipientEmail: 'user@example.com' }),
    ]);
  });

  it('does not send a reminder when the responsible user has no email', async () => {
    const task = {
      id: 'task-id',
      organization_id: actor.organizationId,
      department_id: actor.departmentId,
      created_by: actor.id,
      responsible_user_id: 'recipient-id',
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const query = vi.fn().mockResolvedValue([]);
    const db = {
      manager: { query: managerQuery },
      query,
    } as unknown as DataSource;
    const security = {
      canViewDepartment: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const sendTaskReminder = vi.fn();
    const service = new TasksService(db, security, { sendTaskReminder } as unknown as MailService);

    await expect(service.sendReminder(actor, task.id))
      .rejects.toThrow('Responsible user has no email address');
    expect(sendTaskReminder).not.toHaveBeenCalled();
    const historyInsert = query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO public.task_history'),
    );
    expect(historyInsert?.[1]).toEqual([
      task.id,
      actor.id,
      JSON.stringify({
        status: 'FAILED',
        recipientEmail: null,
        error: 'Responsible user has no email address',
      }),
    ]);
  });

  it('records a failed reminder when email delivery fails', async () => {
    const task = {
      id: 'task-id',
      organization_id: actor.organizationId,
      department_id: actor.departmentId,
      created_by: actor.id,
      responsible_user_id: 'recipient-id',
      title: 'Công việc',
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT email')) return [{ email: 'user@example.com' }];
      return [];
    });
    const db = { manager: { query: managerQuery }, query } as unknown as DataSource;
    const security = {
      canViewDepartment: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const service = new TasksService(db, security, {
      sendTaskReminder: vi.fn().mockRejectedValue(new Error('SMTP delivery failed')),
    } as unknown as MailService);

    await expect(service.sendReminder(actor, task.id)).rejects.toThrow('SMTP delivery failed');
    const historyInsert = query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO public.task_history'),
    );
    expect(historyInsert?.[1]).toEqual([
      task.id,
      actor.id,
      JSON.stringify({
        status: 'FAILED',
        recipientEmail: 'user@example.com',
        error: 'SMTP delivery failed',
      }),
    ]);
  });

  it('allows department viewers to read assignments for tasks in their department', async () => {
    const task = {
      id: 'task-id',
      organization_id: actor.organizationId,
      department_id: actor.departmentId,
      created_by: 'another-user',
      assigned_by: 'another-user',
      responsible_user_id: null,
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const db = {
      manager: { query: managerQuery },
    } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(false),
      canViewDepartment: vi.fn().mockResolvedValue(true),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await expect(service.get(actor, task.id)).resolves.toEqual({
      ...task,
      resultFiles: [],
      sourceFile: null,
    });
    expect(security.canViewDepartment).toHaveBeenCalledWith(actor, task.department_id);
  });

  it('returns result file metadata and a task-scoped download URL', async () => {
    const task = {
      id: 'task-id',
      organization_id: actor.organizationId,
      department_id: actor.departmentId,
      created_by: actor.id,
      assigned_by: actor.id,
      responsible_user_id: null,
    };
    const file = {
      id: 'file-id',
      file_name: 'result.pdf',
      mime_type: 'application/pdf',
      file_size: '1234',
      created_at: new Date('2026-11-03T00:00:00.000Z'),
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([file])
      .mockResolvedValueOnce([]);
    const db = {
      manager: { query: managerQuery },
    } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(false),
      canViewDepartment: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await expect(service.get(actor, task.id)).resolves.toMatchObject({
      resultFiles: [{
        id: file.id,
        fileName: file.file_name,
        mimeType: file.mime_type,
        fileSize: file.file_size,
        downloadUrl: `/api/tasks/${task.id}/result-files/${file.id}/download`,
      }],
    });
  });

  describe('TasksService comment notifications', () => {
    it('includes the comment author name in the notification content', async () => {
      const actor: TaskActor = {
        id: 'commenter-id',
        organizationId: 'organization-id',
        departmentId: 'department-id',
        roles: [],
      };
      const task = {
        id: 'task-id',
        organization_id: actor.organizationId,
        department_id: actor.departmentId,
        created_by: 'recipient-id',
        assigned_by: 'recipient-id',
        responsible_user_id: actor.id,
      };
      const notificationContent = 'Nội dung bình luận';
      const managerQuery = vi.fn(async (sql: string) => {
        if (sql.includes('FROM public.tasks WHERE')) return [task];
        return [];
      });
      const transactionQuery = vi.fn(async (sql: string) => {
        if (sql.includes('INSERT INTO public.task_comments')) {
          return [{ id: 'comment-id' }];
        }
        if (sql.includes('SELECT full_name FROM public.users')) {
          return [{ full_name: 'Nguyễn Văn A' }];
        }
        return [];
      });
      const db = {
        manager: { query: managerQuery },
        transaction: vi.fn(
          async (callback: (manager: { query: typeof transactionQuery }) => Promise<unknown>) =>
            callback({ query: transactionQuery }),
        ),
      } as unknown as DataSource;
      const security = {
        canViewDepartment: vi.fn().mockResolvedValue(false),
      } as unknown as TaskSecurityService;
      const service = createService(db, security);

      await service.comment(actor, task.id, { content: notificationContent });

      const notificationQuery = transactionQuery.mock.calls.find(([sql]) =>
        sql.includes('INSERT INTO public.notifications'),
      );
      expect(notificationQuery?.[1]?.[3]).toBe(
        `Người bình luận: Nguyễn Văn A\n${notificationContent}`,
      );
    });
  });

  it('filters task lists by documentId in the database query', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ id: 'task-id', document_id: 'document-id' }]);
    const db = { query } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(false),
      canViewDepartment: vi.fn().mockResolvedValue(false),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await service.list(actor, { documentId: 'document-id' });

    expect(query.mock.calls[0][0]).toContain('t.document_id=$3');
    expect(query.mock.calls[0][1]).toEqual([
      actor.organizationId,
      actor.id,
      'document-id',
    ]);
    expect(query.mock.calls[1][0]).toContain('t.document_id=$3');
  });

  it('includes same-department tasks in the task list for department viewers', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ id: 'task-id' }]);
    const db = { query } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(false),
      canViewDepartment: vi.fn().mockResolvedValue(true),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await service.list(actor, {});

    expect(query.mock.calls[0][0]).toContain('t.department_id=$3');
    expect(query.mock.calls[0][1]).toEqual([
      actor.organizationId,
      actor.id,
      actor.departmentId,
    ]);
  });

  it('returns only public aggregate task metrics grouped by organization and department', async () => {
    const data = [{
      organizationId: 'organization-id',
      organizationName: 'Cơ quan',
      departmentId: 'department-id',
      departmentName: 'Phòng',
      total: 3,
      completed: 1,
    }];
    const query = vi.fn().mockResolvedValue(data);
    const service = createService({ query } as unknown as DataSource, {} as TaskSecurityService);

    await expect(service.publicDepartmentReport()).resolves.toMatchObject({ data });
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][0]).toContain("unit.report_status = 'COMPLETED'");
    expect(query.mock.calls[0][0]).toContain('t.is_confidential = FALSE');
    expect(query.mock.calls[0][0]).toContain('r.work_status AS report_status');
    expect(query.mock.calls[0][0]).toContain('GROUP BY o.id, o.name, d.id, d.name');
    expect(query.mock.calls[0][0]).not.toContain('full_name');
    expect(query.mock.calls[0][0]).not.toContain('description');
  });

  it('filters the public report by inclusive start and due date ranges', async () => {
    const query = vi.fn().mockResolvedValue([]);
    const service = createService({ query } as unknown as DataSource, {} as TaskSecurityService);

    await service.publicDepartmentReport({
      startDateFrom: '2026-01-01',
      startDateTo: '2026-01-31',
      dueDateFrom: '2026-02-01',
      dueDateTo: '2026-02-28',
    });

    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][0]).toContain('unit.start_date >= $1::date');
    expect(query.mock.calls[0][0]).toContain('unit.start_date <= $2::date');
    expect(query.mock.calls[0][0]).toContain('unit.due_date >= $3::date');
    expect(query.mock.calls[0][0]).toContain('unit.due_date <= $4::date');
    expect(query.mock.calls[0][1]).toEqual([
      '2026-01-01',
      '2026-01-31',
      '2026-02-01',
      '2026-02-28',
    ]);
  });

  it('rejects reversed date ranges in the public report', async () => {
    const query = vi.fn();
    const service = createService({ query } as unknown as DataSource, {} as TaskSecurityService);

    await expect(service.publicDepartmentReport({
      startDateFrom: '2026-02-01',
      startDateTo: '2026-01-31',
    })).rejects.toThrow('startDateFrom must not be after startDateTo');
    expect(query).not.toHaveBeenCalled();
  });

  it('lets TASK_VIEW_ALL users list tasks across organizations', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ total: 10 }])
      .mockResolvedValueOnce([{ id: 'task-id' }]);
    const db = { query } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(true),
      canViewDepartment: vi.fn(),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await service.list(actor, {});

    expect(query.mock.calls[0][0]).toContain('WHERE TRUE');
    expect(query.mock.calls[0][0]).not.toContain('organization_id=$1');
    expect(query.mock.calls[0][1]).toEqual([]);
    expect(security.canViewDepartment).not.toHaveBeenCalled();
  });

  it('does not restrict TASK_VIEW_ALL users to their own tasks on my-tasks', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ total: 10 }])
      .mockResolvedValueOnce([{ id: 'task-id' }]);
    const db = { query } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(true),
      canViewDepartment: vi.fn(),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await service.list(actor, {}, true);

    expect(query.mock.calls[0][0]).toContain('WHERE TRUE');
    expect(query.mock.calls[0][0]).not.toContain('responsible_user_id');
    expect(query.mock.calls[0][1]).toEqual([]);
  });

  it('lets TASK_VIEW_ALL users read a task outside their organization', async () => {
    const task = {
      id: 'task-id',
      organization_id: 'another-organization',
      department_id: null,
    };
    const managerQuery = vi.fn()
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const db = {
      manager: { query: managerQuery },
    } as unknown as DataSource;
    const security = {
      hasAnyPermission: vi.fn().mockResolvedValue(true),
    } as unknown as TaskSecurityService;
    const service = createService(db, security);

    await expect(service.get(actor, task.id)).resolves.toMatchObject(task);
    expect(managerQuery.mock.calls[0][0]).toBe('SELECT * FROM public.tasks WHERE id=$1');
    expect(managerQuery.mock.calls[0][1]).toEqual([task.id]);
  });
});
