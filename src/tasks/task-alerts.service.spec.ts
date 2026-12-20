import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DataSource } from 'typeorm';
import { MailService } from '../mail/mail.service';
import { TaskSecurityService, type TaskActor } from './security/task-security.service';
import { TaskAlertsService } from './task-alerts.service';
import { CreateTaskAlertDto } from './dto/task-alert.dto';

describe('TaskAlertsService', () => {
  const actor: TaskActor = { id: 'sender', organizationId: 'org', departmentId: null, roles: [] };
  const task = { id: 'task', organization_id: 'org', department_id: 'dept', responsible_user_id: 'recipient', title: 'Việc', is_multi_department: false };
  const dto: CreateTaskAlertDto = { recipientId: 'recipient', recipientType: 'RESPONSIBLE', method: 'IN_APP', message: 'Xin xử lý' };

  function setup(overrides: { allowed?: boolean; task?: object; routes?: object[]; recipients?: object[]; mailError?: Error } = {}) {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM public.tasks')) return [overrides.task ?? task];
      if (sql.includes('FROM public.task_workflow_routes')) return overrides.routes ?? [];
      if (sql.includes('SELECT u.id,u.full_name,u.email')) return overrides.recipients ?? [{ id: 'recipient', full_name: 'Người nhận', email: 'user@example.com' }];
      if (sql.includes('SELECT full_name')) return [{ full_name: 'Lãnh đạo' }];
      if (sql.includes('INSERT INTO public.task_alerts')) return [{ id: 'alert', status: 'PENDING', attempt_number: 1 }];
      if (sql.includes("SET status='SENT'")) return [[{ id: 'alert', status: 'SENT' }], 1];
      if (sql.includes('count(*)::int AS total')) return [{ total: 1, sent: 1, failed: 0, pending: 0 }];
      if (sql.includes('OVER (PARTITION BY')) return [{
        task_attempt_count: 3,
        recipient_method_attempt_count: 3,
        recipient_method_sent_count: 1,
      }];
      return [];
    });
    const manager = { query };
    const db = { manager, query, transaction: async (fn: (m: typeof manager) => unknown) => fn(manager) } as unknown as DataSource;
    const security = { hasAnyRole: vi.fn().mockResolvedValue(overrides.allowed ?? true) } as unknown as TaskSecurityService;
    const sendTaskReminder = vi.fn();
    if (overrides.mailError) sendTaskReminder.mockRejectedValue(overrides.mailError);
    else sendTaskReminder.mockResolvedValue(undefined);
    const service = new TaskAlertsService(db, security, { sendTaskReminder } as unknown as MailService);
    return { service, query, sendTaskReminder, security };
  }

  it('creates an internal notification and alert in the same transaction', async () => {
    const { service, query, sendTaskReminder } = setup();
    await expect(service.send(actor, 'task', dto)).resolves.toEqual({ id: 'alert', status: 'SENT' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.notifications'),
      [['recipient'], 'task', 'Cảnh báo công việc', 'Việc\nNgười gửi: Lãnh đạo\nXin xử lý', 'TASK_ALERT']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.task_alerts'),
      ['task', null, 'sender', 'Lãnh đạo', 'recipient', 'Người nhận', null, 'RESPONSIBLE', 'IN_APP', 'Xin xử lý']);
    expect(sendTaskReminder).not.toHaveBeenCalled();
  });

  it('checks role in the database even when the token claims leadership', async () => {
    const { service, query } = setup({ allowed: false });
    await expect(service.send({ ...actor, roles: ['LANH_DAO_CO_QUAN'] }, 'task', dto)).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
  });

  it('allows both leadership roles through the database role check', async () => {
    const { service, security } = setup();
    await service.send(actor, 'task', dto);
    expect(security.hasAnyRole).toHaveBeenCalledWith(actor, ['LANH_DAO_CO_QUAN', 'LANH_DAO_PHONG']);
  });

  it('targets the selected active multi-department route and validates the leader role', async () => {
    const { service, query } = setup({
      task: { ...task, is_multi_department: true },
      routes: [{ department_id: 'dept-2', responsible_user_id: 'person-2' }],
    });
    await service.send(actor, 'task', { ...dto, recipientType: 'DEPARTMENT_LEADER', routeId: 'route' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("r.code='LANH_DAO_PHONG'"),
      ['recipient', 'org', 'DEPARTMENT_LEADER', 'person-2', 'dept-2']);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("route_status IN ('PENDING','ACCEPTED')"), ['route', 'task']);
  });

  it('rejects missing or invalid routes and ineligible recipients', async () => {
    const multi = setup({ task: { ...task, is_multi_department: true } });
    await expect(multi.service.send(actor, 'task', dto)).rejects.toBeInstanceOf(BadRequestException);
    await expect(multi.service.send(actor, 'task', { ...dto, routeId: 'wrong' })).rejects.toBeInstanceOf(BadRequestException);
    const invalid = setup({ recipients: [] });
    await expect(invalid.service.send(actor, 'task', dto)).rejects.toBeInstanceOf(BadRequestException);
    expect(invalid.query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.task_alerts'), expect.anything());
    const single = setup();
    await expect(single.service.send(actor, 'task', { ...dto, routeId: 'wrong' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not disclose or send alerts for a task outside the organization', async () => {
    const { service, query } = setup();
    query.mockImplementationOnce(async () => []);
    await expect(service.send(actor, 'foreign-task', dto)).rejects.toBeInstanceOf(NotFoundException);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('organization_id=$2'), ['foreign-task', 'org']);
  });

  it('validates the request shape', async () => {
    const invalid = plainToInstance(CreateTaskAlertDto, {
      recipientId: 'not-a-uuid', recipientType: 'OTHER', method: 'SMS', message: '',
    });
    expect((await validate(invalid)).map(error => error.property).sort())
      .toEqual(['message', 'method', 'recipientId', 'recipientType']);
  });

  it('saves an email attempt before delivery and marks success afterward', async () => {
    const { service, query, sendTaskReminder } = setup();
    await service.send(actor, 'task', { ...dto, method: 'EMAIL' });
    expect(sendTaskReminder).toHaveBeenCalledWith('user@example.com', {
      id: 'task', title: 'Việc', description: 'Cảnh báo từ Lãnh đạo: Xin xử lý', dueDate: undefined,
    });
    const insert = query.mock.invocationCallOrder[query.mock.calls.findIndex(([sql]) => sql.includes('INSERT INTO public.task_alerts'))];
    const update = query.mock.invocationCallOrder[query.mock.calls.findIndex(([sql]) => sql.includes("SET status='SENT'"))];
    expect(insert).toBeLessThan(sendTaskReminder.mock.invocationCallOrder[0]);
    expect(update).toBeGreaterThan(sendTaskReminder.mock.invocationCallOrder[0]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('MAX(previous_alert.attempt_number)'),
      ['task', null, 'sender', 'Lãnh đạo', 'recipient', 'Người nhận', 'user@example.com', 'RESPONSIBLE', 'EMAIL', 'Xin xử lý'],
    );
    const insertSql = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO public.task_alerts'))?.[0];
    expect(insertSql).toContain('WHERE previous_alert.task_id=$1');
    expect(insertSql).not.toContain('previous_alert.method');
    expect(insertSql).not.toContain('previous_alert.recipient_id');
  });

  it('records failed delivery and returns the original error', async () => {
    const { service, query } = setup({ mailError: new Error('SMTP failed') });
    await expect(service.send(actor, 'task', { ...dto, method: 'EMAIL' })).rejects.toThrow('SMTP failed');
    expect(query).toHaveBeenCalledWith(expect.stringContaining("SET status='FAILED'"), ['alert', 'SMTP failed']);
  });

  it('rejects email without an address', async () => {
    const { service, sendTaskReminder } = setup({ recipients: [{ id: 'recipient', full_name: 'X', email: null }] });
    await expect(service.send(actor, 'task', { ...dto, method: 'EMAIL' })).rejects.toBeInstanceOf(BadRequestException);
    expect(sendTaskReminder).not.toHaveBeenCalled();
  });

  it('returns paginated history and sent counts for the whole task', async () => {
    const { service, query } = setup();
    await expect(service.list(actor, 'task', { page: 2, limit: 10 })).resolves.toEqual({
      items: [{ task_attempt_count: 3, recipient_method_attempt_count: 3, recipient_method_sent_count: 1 }],
      total: 1, sent: 1, failed: 0, pending: 0, page: 2, limit: 10,
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('PARTITION BY task_id'), ['task', 10, 10]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('organization_id=$2'), ['task', 'org']);
  });
});
