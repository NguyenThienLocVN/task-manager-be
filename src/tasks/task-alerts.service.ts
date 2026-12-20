import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { MailService } from '../mail/mail.service';
import { NotificationType, notifyUsers } from '../notifications/notification.helper';
import { CreateTaskAlertDto, QueryTaskAlertsDto } from './dto/task-alert.dto';
import { TaskSecurityService, type TaskActor } from './security/task-security.service';

@Injectable()
export class TaskAlertsService {
  constructor(
    private readonly db: DataSource,
    private readonly security: TaskSecurityService,
    private readonly mail: MailService,
  ) {}

  private async authorize(actor: TaskActor) {
    if (!actor.id || !actor.organizationId ||
      !(await this.security.hasAnyRole(actor, ['LANH_DAO_CO_QUAN', 'LANH_DAO_PHONG']))) {
      throw new ForbiddenException('Chỉ lãnh đạo cơ quan hoặc lãnh đạo phòng được sử dụng cảnh báo');
    }
  }

  private async task(manager: EntityManager, actor: TaskActor, id: string, lock = false) {
    const rows = await manager.query(
      `SELECT * FROM public.tasks WHERE id=$1 AND organization_id=$2 ${lock ? 'FOR UPDATE' : ''}`,
      [id, actor.organizationId],
    );
    if (!rows.length) throw new NotFoundException('Không tìm thấy công việc');
    return rows[0];
  }

  async send(actor: TaskActor, taskId: string, dto: CreateTaskAlertDto) {
    await this.authorize(actor);
    const prepared = await this.db.transaction(async manager => {
      const task = await this.task(manager, actor, taskId, true);
      let departmentId = task.department_id;
      let responsibleId = task.responsible_user_id;
      if (task.is_multi_department) {
        if (!dto.routeId) throw new BadRequestException('routeId là bắt buộc cho công việc nhiều phòng');
        const routes = await manager.query(
          `SELECT department_id,responsible_user_id FROM public.task_workflow_routes
           WHERE id=$1 AND task_id=$2 AND is_multi_department=true AND route_status IN ('PENDING','ACCEPTED')`,
          [dto.routeId, taskId],
        );
        if (!routes.length) throw new BadRequestException('Không tìm thấy tuyến phòng đang hoạt động');
        departmentId = routes[0].department_id;
        responsibleId = routes[0].responsible_user_id;
      } else if (dto.routeId) {
        throw new BadRequestException('routeId chỉ áp dụng cho công việc nhiều phòng');
      }

      const recipients = await manager.query(
        `SELECT u.id,u.full_name,u.email FROM public.users u
         WHERE u.id=$1 AND u.organization_id=$2 AND u.is_active=true AND u.is_locked=false
         AND (($3='RESPONSIBLE' AND u.id=$4::uuid)
           OR ($3='DEPARTMENT_LEADER' AND u.department_id=$5::uuid AND EXISTS (
             SELECT 1 FROM public.user_roles ur JOIN public.roles r ON r.id=ur.role_id
             WHERE ur.user_id=u.id AND r.code='LANH_DAO_PHONG' AND r.is_active=true
           ))) FOR SHARE OF u`,
        [dto.recipientId, actor.organizationId, dto.recipientType, responsibleId, departmentId],
      );
      if (!recipients.length) throw new BadRequestException('Người nhận không hợp lệ cho công việc hoặc phòng được chọn');
      const recipient = recipients[0];
      if (dto.method === 'EMAIL' && !recipient.email?.trim()) throw new BadRequestException('Người nhận chưa có email');
      const senders = await manager.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2', [actor.id, actor.organizationId]);
      if (!senders.length) throw new NotFoundException('Không tìm thấy người gửi');
      const senderName: string = senders[0].full_name;
      const rows = await manager.query(
        `INSERT INTO public.task_alerts
         (task_id,route_id,sender_id,sender_name,recipient_id,recipient_name,recipient_email,recipient_type,method,message,attempt_number,status)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
           COALESCE((
             SELECT MAX(previous_alert.attempt_number)
             FROM public.task_alerts previous_alert
             WHERE previous_alert.task_id=$1
           ),0)+1,
           'PENDING'
         RETURNING *`,
        [taskId, dto.routeId ?? null, actor.id, senderName, recipient.id, recipient.full_name,
          dto.method === 'EMAIL' ? recipient.email : null, dto.recipientType, dto.method, dto.message],
      );
      if (dto.method === 'IN_APP') {
        await notifyUsers(manager, {
          actorId: actor.id, taskId, recipientIds: [recipient.id], includeActor: true,
          type: NotificationType.TASK_ALERT, title: 'Cảnh báo công việc',
          content: `${task.title}\nNgười gửi: ${senderName}\n${dto.message}`,
        });
        const [sent]: [Record<string, unknown>[], number] = await manager.query(
          `UPDATE public.task_alerts SET status='SENT',sent_at=NOW() WHERE id=$1 RETURNING *`, [rows[0].id],
        );
        if (!sent.length) throw new NotFoundException('Không tìm thấy lịch sử cảnh báo');
        return { alert: sent[0], task, recipient, senderName };
      }
      return { alert: rows[0], task, recipient, senderName };
    });

    if (dto.method === 'IN_APP') return prepared.alert;
    try {
      await this.mail.sendTaskReminder(prepared.recipient.email, {
        id: taskId,
        title: prepared.task.title,
        description: `Cảnh báo từ ${prepared.senderName}: ${dto.message}`,
        dueDate: prepared.task.due_date
          ? prepared.task.due_date instanceof Date ? prepared.task.due_date.toISOString() : String(prepared.task.due_date)
          : undefined,
      });
    } catch (error) {
      await this.db.query(
        `UPDATE public.task_alerts SET status='FAILED',error_message=$2 WHERE id=$1`,
        [prepared.alert.id, error instanceof Error ? error.message.slice(0, 1000) : 'Không thể gửi email'],
      );
      throw error;
    }
    const [rows]: [Record<string, unknown>[], number] = await this.db.query(
      `UPDATE public.task_alerts SET status='SENT',sent_at=NOW() WHERE id=$1 RETURNING *`, [prepared.alert.id],
    );
    if (!rows.length) throw new NotFoundException('Không tìm thấy lịch sử cảnh báo sau khi gửi email');
    return rows[0];
  }

  async list(actor: TaskActor, taskId: string, query: QueryTaskAlertsDto) {
    await this.authorize(actor);
    await this.task(this.db.manager, actor, taskId);
    const totals = await this.db.query(
      `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status='SENT')::int AS sent,
        count(*) FILTER (WHERE status='FAILED')::int AS failed,
        count(*) FILTER (WHERE status='PENDING')::int AS pending
       FROM public.task_alerts WHERE task_id=$1`, [taskId],
    );
    const items = await this.db.query(
      `SELECT * FROM (
         SELECT a.*,
           count(*) OVER (PARTITION BY task_id)::int AS task_attempt_count,
           count(*) OVER (PARTITION BY task_id)::int AS recipient_method_attempt_count,
           count(*) FILTER (WHERE status='SENT')
             OVER (PARTITION BY recipient_id,method)::int AS recipient_method_sent_count
         FROM public.task_alerts a WHERE task_id=$1
       ) alerts ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3`,
      [taskId, query.limit, (query.page - 1) * query.limit],
    );
    return { items, ...totals[0], page: query.page, limit: query.limit };
  }
}
