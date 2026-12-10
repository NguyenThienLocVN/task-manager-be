import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { unlink } from 'node:fs/promises';
import { CommentDto, CreateTaskDto, ProgressDto, QueryTasksDto, UpdateTaskDto } from './dto/tasks.dto';
import type { TaskActor as Actor } from './security/task-security.service';
import { notifyUsers, NotificationType } from '../notifications/notification.helper';
import { TaskSecurityService } from './security/task-security.service';
import { MailService } from '../mail/mail.service';
import { deleteStoredFile, persistFile } from '../documents/file-storage';
import { departmentRecipients, routeNotificationContent } from './workflow/department-recipients';


const editable = new Set(['title','description','task_code','document_id','plan_id','start_date','due_date','priority','is_important','is_confidential']);
const snake = (name: string) => name.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const allowedChildTables = ['task_assignments', 'task_progress', 'task_comments', 'task_history'] as const;
@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);
  constructor(
    private readonly db: DataSource,
    private readonly security: TaskSecurityService,
    private readonly mail: MailService,
  ) {}
  private org(actor: Actor) {
    // Fail closed: never silently remove tenancy restrictions for missing JWT claims.
    if (!actor?.id || !actor.organizationId) throw new ForbiddenException('Missing actor organization');
    return actor.organizationId;
  }
  private async task(manager: EntityManager, actor: Actor, id: string, lock = false): Promise<any> {
    const rows = await manager.query(`SELECT * FROM public.tasks WHERE id=$1 AND organization_id=$2 ${lock ? 'FOR UPDATE' : ''}`, [id, this.org(actor)]);
    if (!rows.length) throw new NotFoundException('Task not found in your organization');
    return rows[0];
  }
  private canViewAllTasks(actor: Actor) {
    return this.security.hasAnyPermission(actor, ['TASK_VIEW_ALL']);
  }
  private async canRead(m: EntityManager, actor: Actor, task: any): Promise<void> {
    if (task.organization_id !== this.org(actor)) throw new ForbiddenException();
    const assigned=await m.query('SELECT 1 FROM public.task_assignments WHERE task_id=$1 AND user_id=$2 AND is_active=true LIMIT 1',[task.id,actor.id]);
    const manager=task.department_id ? await m.query('SELECT 1 FROM public.task_department_managers WHERE department_id=$1 AND user_id=$2 AND is_active=true LIMIT 1',[task.department_id,actor.id]) : [];
    const departmentViewer = await this.security.canViewDepartment(actor, task.department_id);
    let sharedAccess = false;
    if (task.is_multi_department) {
      const canViewOwnDepartment = await this.security.canViewDepartment(actor, actor.departmentId);
      const routes = await m.query(`SELECT 1 FROM public.task_workflow_routes r
        WHERE r.task_id=$1 AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED')
        AND (EXISTS (SELECT 1 FROM public.task_department_managers dm
          WHERE dm.department_id=r.department_id AND dm.user_id=$2 AND dm.is_active=true)
          OR ($3::boolean AND r.department_id=$4)) LIMIT 1`,
      [task.id, actor.id, canViewOwnDepartment, actor.departmentId]);
      sharedAccess = routes.length > 0;
    }
    if (![task.created_by,task.assigned_by,task.responsible_user_id].includes(actor.id) && !assigned.length && !manager.length && !departmentViewer && !sharedAccess)
      throw new ForbiddenException('Bạn không tham gia công việc này');
  }
  private assertManager(actor: Actor, task: any) {
    if (actor.id !== task.created_by && actor.id !== task.assigned_by) throw new ForbiddenException('Chỉ người tạo/giao được chỉnh sửa');
  }
  async create(actor: Actor, dto: CreateTaskDto, file?: Express.Multer.File) {
    let stored: Awaited<ReturnType<typeof persistFile>> | undefined;
    try {
      if (file && dto.documentId) throw new BadRequestException('Choose either documentId or a source file');
      if (dto.organizationId !== this.org(actor)) throw new ForbiddenException('Cross-organization write blocked');
      if (dto.startDate && dto.dueDate && dto.startDate > dto.dueDate) throw new BadRequestException('dueDate before startDate');
      const departments = dto.departmentIds;
      const requestedMain = dto.mainDepartmentId;
      if (requestedMain !== undefined && (!departments || !departments.some(id => id.toLowerCase() === requestedMain.toLowerCase()))) {
        throw new BadRequestException('mainDepartmentId must be one of departmentIds');
      }
      if (departments && departments.length > 1 && !dto.mainDepartmentId) {
        throw new BadRequestException('mainDepartmentId is required when assigning multiple departments');
      }
      const mainDepartmentId = requestedMain ?? (departments?.length === 1 ? departments[0] : undefined);
      return await this.db.transaction(async m => {
        if (dto.parentTaskId) {const parent=await this.task(m, actor, dto.parentTaskId);await this.canRead(m,actor,parent);}
        if (departments !== undefined) {
          if (!departments.length || new Set(departments.map(id => id.toLowerCase())).size !== departments.length) throw new BadRequestException('Invalid departments');
          const valid = await m.query(
            'SELECT id FROM public.departments WHERE id=ANY($1::uuid[]) AND organization_id=$2 AND is_active=true',
            [departments, this.org(actor)],
          );
          if (valid.length !== departments.length) throw new BadRequestException('Invalid department');
        }
        const rows = await m.query(`INSERT INTO public.tasks
        (task_code,title,description,document_id,plan_id,parent_task_id,organization_id,department_id,assigned_by,responsible_user_id,start_date,due_date,priority,status,progress_percent,is_important,is_confidential,created_by,created_at,updated_at,is_multi_department)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$16,0,$14,$15,$9,NOW(),NOW(),$17) RETURNING *`,
        [dto.taskCode ?? null,dto.title,dto.description ?? null,dto.documentId ?? null,dto.planId ?? null,dto.parentTaskId ?? null,dto.organizationId,null,actor.id,null,dto.startDate ?? null,dto.dueDate ?? null,dto.priority ?? 3,dto.isImportant ?? false,dto.isConfidential ?? false,departments ? 'ASSIGNED' : 'NEW',!!departments]);
        let sourceFile: { id: string; fileName: string; mimeType: string; fileSize: string; createdAt: Date; downloadUrl: string } | undefined;
        if (file) {
          stored = await persistFile(file, true);
          const files = await m.query(`INSERT INTO public.task_source_files
            (task_id,uploaded_by,file_name,storage_key,mime_type,file_size)
            VALUES($1,$2,$3,$4,$5,$6) RETURNING id,file_name,mime_type,file_size,created_at`,
          [rows[0].id, actor.id, stored.name, stored.key, stored.mime, stored.size]);
          const source = files[0];
          sourceFile = { id: source.id, fileName: source.file_name, mimeType: source.mime_type,
            fileSize: source.file_size, createdAt: source.created_at, downloadUrl: `/api/tasks/${rows[0].id}/source-file` };
        }
        if (departments) {
          const issuers = await m.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2', [actor.id, this.org(actor)]);
          if (!issuers.length) throw new NotFoundException('Issuer not found');
          const routes = [];
          const departmentsWithoutLeaders: string[] = [];
          const recipients: string[] = [];
          for (const departmentId of departments) {
            const route = await m.query(`INSERT INTO public.task_workflow_routes
              (task_id,route_type,department_id,issued_by,is_multi_department,work_status,department_role)
              VALUES($1,'DEPARTMENT',$2,$3,true,'ASSIGNED',$4) RETURNING *`,
            [rows[0].id, departmentId, actor.id, departmentId.toLowerCase() === mainDepartmentId?.toLowerCase() ? 'MAIN' : 'COORDINATE']);
            routes.push(route[0]);
            const leaders = await departmentRecipients(m, departmentId, this.org(actor));
            if (!leaders.length) departmentsWithoutLeaders.push(departmentId);
            recipients.push(...leaders);
          }
          await notifyUsers(m, {
            actorId: actor.id, taskId: rows[0].id, recipientIds: recipients,
            includeActor: true,
            type: NotificationType.TASK_ROUTED, title: 'Bạn được giao công việc mới',
            content: routeNotificationContent(dto.title, rows[0].due_date, issuers[0].full_name),
          });
          await m.query(`INSERT INTO public.task_history(task_id,action,performed_by,old_value,new_value,created_at)
            VALUES($1,'ROUTE',$2,NULL,$3,NOW())`, [rows[0].id, actor.id, JSON.stringify(departments)]);
          return { ...rows[0], routes, departmentsWithoutLeaders, ...(sourceFile ? { sourceFile } : {}) };
        }
        return sourceFile ? { ...rows[0], sourceFile } : rows[0];
      });
    } catch (error) {
      if (stored) await deleteStoredFile(stored.key);
      throw error;
    } finally {
      if (file) await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
  async get(actor: Actor, id: string) {
    const canViewAll = await this.canViewAllTasks(actor);
    let t: any;
    if (canViewAll) {
      const rows = await this.db.manager.query(
        'SELECT * FROM public.tasks WHERE id=$1',
        [id],
      );
      if (!rows.length) throw new NotFoundException('Task not found');
      t = rows[0];
    } else {
      t = await this.task(this.db.manager, actor, id);
      await this.canRead(this.db.manager, actor, t);
    }
    const files=await this.db.manager.query(
      `SELECT id,file_name,mime_type,file_size,created_at,route_id
       FROM public.task_result_files WHERE task_id=$1 ORDER BY created_at DESC`,
      [id],
    );
    const sources=await this.db.manager.query(
      'SELECT id,file_name,mime_type,file_size,created_at FROM public.task_source_files WHERE task_id=$1',
      [id],
    );
    const source=sources[0];
    return {
      ...t,
      sourceFile: source ? { id: source.id, fileName: source.file_name, mimeType: source.mime_type,
        fileSize: source.file_size, createdAt: source.created_at, downloadUrl: `/api/tasks/${id}/source-file` } : null,
      resultFiles: files.map((file: {
        id: string;
        file_name: string;
        mime_type: string;
        file_size: string;
        created_at: Date;
        route_id: string | null;
      }) => ({
        id: file.id,
        fileName: file.file_name,
        mimeType: file.mime_type,
        fileSize: file.file_size,
        createdAt: file.created_at,
        downloadUrl: `/api/tasks/${id}/result-files/${file.id}/download`,
        ...(file.route_id ? { routeId: file.route_id } : {}),
      })),
    };
  }
  async sourceFile(actor: Actor, taskId: string) {
    await this.get(actor, taskId);
    const files = await this.db.manager.query(
      'SELECT file_name,storage_key,mime_type FROM public.task_source_files WHERE task_id=$1', [taskId],
    );
    if (!files.length) throw new NotFoundException('Task source file not found');
    return files[0];
  }
  async sendReminder(actor: Actor, id: string, routeId?: string) {
    const task = await this.task(this.db.manager, actor, id);
    await this.canRead(this.db.manager, actor, task);

    let email: string | undefined;
    try {
      let responsibleUserId = task.responsible_user_id;
      if (task.is_multi_department) {
        if (!routeId) throw new BadRequestException('routeId required for a multi-department task');
        const routes = await this.db.query(`SELECT responsible_user_id FROM public.task_workflow_routes
          WHERE task_id=$1 AND id=$2 AND is_multi_department=true AND route_status='ACCEPTED'`, [id, routeId]);
        if (!routes.length) throw new BadRequestException('Accepted department route not found');
        responsibleUserId = routes[0].responsible_user_id;
      } else if (routeId) {
        throw new BadRequestException('routeId is only supported for multi-department tasks');
      }
      if (!responsibleUserId) {
        throw new BadRequestException('Task has no responsible user');
      }

      const recipients = await this.db.query(
        `SELECT email FROM public.users
         WHERE id=$1 AND organization_id=$2 AND is_active=true`,
        [responsibleUserId, this.org(actor)],
      );
      email = recipients[0]?.email;
      if (!email) {
        throw new BadRequestException('Responsible user has no email address');
      }

      await this.mail.sendTaskReminder(email, {
        id: task.id,
        title: task.title,
        description: task.description ?? undefined,
        dueDate: task.due_date
          ? task.due_date instanceof Date
            ? task.due_date.toISOString()
            : String(task.due_date)
          : undefined,
      });
    } catch (error) {
      await this.recordReminderHistory(id, actor.id, {
        status: 'FAILED',
        recipientEmail: email ?? null,
        error: error instanceof Error ? error.message : 'Không thể gửi email',
      });
      throw error;
    }

    await this.recordReminderHistory(id, actor.id, {
      status: 'SUCCESS',
      recipientEmail: email,
    });
    return { sent: true };
  }
  private async recordReminderHistory(
    taskId: string,
    actorId: string,
    result: { status: 'SUCCESS' | 'FAILED'; recipientEmail: string | null; error?: string },
  ) {
    await this.db.query(
      `INSERT INTO public.task_history
       (task_id, action, performed_by, old_value, new_value, created_at)
       VALUES ($1, 'REMINDER', $2, NULL, $3, NOW())`,
      [taskId, actorId, JSON.stringify(result)],
    );
  }
  async resultFile(actor: Actor, taskId: string, fileId: string) {
    await this.get(actor, taskId);
    const rows = await this.db.manager.query(
      `SELECT id,file_name,storage_key,mime_type,file_size
       FROM public.task_result_files WHERE id=$1 AND task_id=$2`,
      [fileId, taskId],
    );
    if (!rows.length) throw new NotFoundException('Task result file not found');
    return rows[0];
  }
  private async buildFilters(actor: Actor, q: Partial<QueryTasksDto>, mine=false) {
    const canViewAll = await this.canViewAllTasks(actor);
    const params:any[] = canViewAll ? [] : [this.org(actor), actor.id];
    const visibility = canViewAll ? [] : [
      't.created_by=$2',
      't.assigned_by=$2',
      't.responsible_user_id=$2',
      'EXISTS(SELECT 1 FROM public.task_assignments a WHERE a.task_id=t.id AND a.user_id=$2 AND a.is_active=true)',
      'EXISTS(SELECT 1 FROM public.task_department_managers dm WHERE dm.department_id=t.department_id AND dm.user_id=$2 AND dm.is_active=true)',
      `EXISTS(SELECT 1 FROM public.task_workflow_routes r JOIN public.task_department_managers dm ON dm.department_id=r.department_id
        WHERE r.task_id=t.id AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED') AND dm.user_id=$2 AND dm.is_active=true)`,
    ];
    if (!canViewAll && await this.security.canViewDepartment(actor, actor.departmentId)) {
      params.push(actor.departmentId);
      visibility.push(`t.department_id=$${params.length}`);
      visibility.push(`EXISTS(SELECT 1 FROM public.task_workflow_routes r WHERE r.task_id=t.id AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED') AND r.department_id=$${params.length})`);
    }
    const filters = canViewAll
      ? []
      : [`t.organization_id=$1`, `(${visibility.join(' OR ')})`];
    const add=(field:string,value:unknown)=>{params.push(value);filters.push(`${field}=$${params.length}`)};

    if (q.organizationId) {
      if (!canViewAll && q.organizationId !== actor.organizationId) {
        throw new ForbiddenException();
      }
      if (canViewAll) add('t.organization_id', q.organizationId);
    }
    if(q.documentId) add('t.document_id',q.documentId);
    if(q.responsibleUserId) {
      params.push(q.responsibleUserId);
      filters.push(`(t.responsible_user_id=$${params.length} OR EXISTS(SELECT 1 FROM public.task_workflow_routes r WHERE r.task_id=t.id AND r.is_multi_department AND r.responsible_user_id=$${params.length}))`);
    }
    if(q.status) add('t.status',q.status);
    if(q.departmentId) {
      params.push(q.departmentId);
      filters.push(`(t.department_id=$${params.length} OR EXISTS(SELECT 1 FROM public.task_workflow_routes r WHERE r.task_id=t.id AND r.is_multi_department AND r.department_id=$${params.length}))`);
    }
    const range=(from?:string,to?:string,label='')=>{if(from&&to&&from>to) throw new BadRequestException(`${label}From must not be after ${label}To`);};
    range(q.startDateFrom,q.startDateTo,'startDate');
    range(q.dueDateFrom,q.dueDateTo,'dueDate');
    const addCmp=(field:string,op:'>='|'<=',value?:string)=>{if(!value) return;params.push(value);filters.push(`${field} ${op} $${params.length}::date`)};
    addCmp('t.start_date','>=',q.startDateFrom);
    addCmp('t.start_date','<=',q.startDateTo);
    addCmp('t.due_date','>=',q.dueDateFrom);
    addCmp('t.due_date','<=',q.dueDateTo);
    if(q.search){params.push('%'+q.search+'%');filters.push(`(t.title ILIKE $${params.length} OR t.task_code ILIKE $${params.length})`);}
    if(q.overdue==='true') filters.push(`t.due_date < CURRENT_DATE AND t.status NOT IN ('COMPLETED','CANCELLED')`);
    if(mine && !canViewAll) {
      params.push(actor.id);
      const actorParam = `$${params.length}`;
      filters.push(`(t.responsible_user_id=${actorParam} OR EXISTS(SELECT 1 FROM public.task_assignments a WHERE a.task_id=t.id AND a.user_id=${actorParam} AND a.is_active=true))`);
    }
    return {where:filters.length ? filters.join(' AND ') : 'TRUE',params};
  }
  async list(actor: Actor, q: QueryTasksDto, mine=false) {
    const {where,params}=await this.buildFilters(actor,q,mine);
    const count=await this.db.query(`SELECT count(*)::int total FROM public.tasks t WHERE ${where}`,params);
    const limit=q.limit??20,page=q.page??1;
    const data=await this.db.query(`SELECT t.* FROM public.tasks t WHERE ${where} ORDER BY t.created_at DESC,t.id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,[...params,limit,(page-1)*limit]);
    return {data,meta:{total:count[0].total,page,limit,totalPages:Math.ceil(count[0].total/limit)}};
  }
  async update(actor: Actor, id: string, dto: UpdateTaskDto) {
    return this.db.transaction(async m => {
      const old=await this.task(m,actor,id,true); this.assertManager(actor,old);
      if (['COMPLETED','CANCELLED'].includes(old.status)) throw new BadRequestException('Closed task');
      if (dto.documentId) {
        const source = await m.query('SELECT 1 FROM public.task_source_files WHERE task_id=$1', [id]);
        if (source.length) throw new BadRequestException('Task already has a source file');
      }
      const changes=Object.entries(dto).filter(([k,v]) => v!==undefined && editable.has(snake(k)));
      if (!changes.length) return old;
      const columns=changes.map(([k],i) => `${snake(k)}=$${i+2}`).join(', ');
      const rows=await m.query(`UPDATE public.tasks SET ${columns},updated_at=NOW() WHERE id=$1 RETURNING *`,[id,...changes.map(([,v])=>v)]);
      return rows[0];
    });
  }
  async delete(actor: Actor, id: string) {
    const deleted = await this.db.transaction(async m => {
      const root = await this.task(m, actor, id, true);
      this.assertManager(actor, root);

      const descendants = await m.query(
        `WITH RECURSIVE task_tree(id) AS (
          SELECT id
          FROM public.tasks
          WHERE id=$1 AND organization_id=$2
          UNION
          SELECT child.id
          FROM public.tasks child
          INNER JOIN task_tree parent ON child.parent_task_id=parent.id
          WHERE child.organization_id=$2
        )
        SELECT id FROM task_tree`,
        [id, this.org(actor)],
      );
      const taskIds = descendants.map((row: { id: string }) => row.id);

      await m.query(
        'SELECT id FROM public.tasks WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [taskIds],
      );
      await m.query('DELETE FROM public.task_assignments WHERE task_id=ANY($1::uuid[])', [taskIds]);
      await m.query('DELETE FROM public.task_progress WHERE task_id=ANY($1::uuid[])', [taskIds]);
      await m.query('DELETE FROM public.task_comments WHERE task_id=ANY($1::uuid[])', [taskIds]);
      await m.query('DELETE FROM public.task_history WHERE task_id=ANY($1::uuid[])', [taskIds]);
      await m.query('DELETE FROM public.notifications WHERE task_id=ANY($1::uuid[])', [taskIds]);
      const [files]: [{ storage_key: string }[], number] = await m.query(
        'DELETE FROM public.task_result_files WHERE task_id=ANY($1::uuid[]) RETURNING storage_key',
        [taskIds],
      );
      const [sourceFiles]: [{ storage_key: string }[], number] = await m.query(
        'DELETE FROM public.task_source_files WHERE task_id=ANY($1::uuid[]) RETURNING storage_key', [taskIds],
      );
      await m.query('DELETE FROM public.task_workflow_routes WHERE task_id=ANY($1::uuid[])', [taskIds]);
      await m.query('DELETE FROM public.tasks WHERE id=ANY($1::uuid[])', [taskIds]);

      return { files, sourceFiles, result: { deleted: true, id, deletedCount: taskIds.length } };
    });
    await Promise.all(
      deleted.files.map((f: { storage_key: string }) => deleteStoredFile(f.storage_key).catch(() => {
        this.logger.warn('Unable to remove a task result file');
      })),
    );
    await Promise.all(
      deleted.sourceFiles.map((f: { storage_key: string }) => deleteStoredFile(f.storage_key).catch(() => {
        this.logger.warn('Unable to remove a task source file');
      })),
    );
    return deleted.result;
  }
  async subtasks(actor:Actor,id:string) {
    const parent = await this.get(actor,id);
    if (await this.canViewAllTasks(actor)) {
      return this.db.query(
        `SELECT t.* FROM public.tasks t
         WHERE t.parent_task_id=$1 AND t.organization_id=$2
         ORDER BY t.created_at DESC LIMIT 100`,
        [id, parent.organization_id],
      );
    }
    const params: unknown[] = [id, actor.organizationId, actor.id];
    let departmentScope = '';
    if (await this.security.canViewDepartment(actor, actor.departmentId)) {
      params.push(actor.departmentId);
      departmentScope = ` OR t.department_id=$${params.length} OR EXISTS(SELECT 1 FROM public.task_workflow_routes r WHERE r.task_id=t.id AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED') AND r.department_id=$${params.length})`;
    }
    return this.db.query(`SELECT t.* FROM public.tasks t WHERE t.parent_task_id=$1 AND t.organization_id=$2 AND (t.created_by=$3 OR t.assigned_by=$3 OR t.responsible_user_id=$3 OR EXISTS(SELECT 1 FROM public.task_assignments a WHERE a.task_id=t.id AND a.user_id=$3 AND a.is_active=true) OR EXISTS(SELECT 1 FROM public.task_workflow_routes r JOIN public.task_department_managers dm ON dm.department_id=r.department_id WHERE r.task_id=t.id AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED') AND dm.user_id=$3 AND dm.is_active=true)${departmentScope}) ORDER BY t.created_at DESC LIMIT 100`,params);
  }
  async addProgress(actor:Actor,id:string,dto:ProgressDto) {
    return this.db.transaction(async m=>{
      const t=await this.task(m,actor,id,true); await this.canRead(m,actor,t);
      if(t.is_multi_department) {
        if(!dto.routeId) throw new BadRequestException('routeId required for a multi-department task');
        const routes=await m.query(`SELECT * FROM public.task_workflow_routes WHERE id=$1 AND task_id=$2 AND is_multi_department=true AND route_status='ACCEPTED' FOR UPDATE`,[dto.routeId,id]);
        const route=routes[0];
        if(!route) throw new BadRequestException('Accepted department route not found');
        if(route.responsible_user_id!==actor.id && actor.id!==t.created_by && actor.id!==t.assigned_by) throw new ForbiddenException('Not assigned to this department');
        if(!['ASSIGNED','IN_PROGRESS'].includes(route.work_status)) throw new BadRequestException('Department route is not in progress');
        const rows=await m.query(`INSERT INTO public.task_progress(task_id,user_id,progress_percent,content,difficulties,proposed_solution,created_at,route_id) VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7) RETURNING *`,[id,actor.id,dto.progressPercent,dto.content??null,dto.difficulties??null,dto.proposedSolution??null,route.id]);
        await m.query(`UPDATE public.task_workflow_routes SET progress_percent=$2,work_status='IN_PROGRESS' WHERE id=$1`,[route.id,dto.progressPercent]);
        await m.query(`UPDATE public.tasks SET progress_percent=(SELECT COALESCE(AVG(progress_percent),0) FROM public.task_workflow_routes WHERE task_id=$1 AND is_multi_department AND route_status IN ('PENDING','ACCEPTED')),updated_at=NOW() WHERE id=$1`,[id]);
        await m.query('INSERT INTO public.task_history(task_id,action,performed_by,old_value,new_value,created_at) VALUES ($1,$2,$3,$4,$5,NOW())',[id,'PROGRESS',actor.id,JSON.stringify({routeId:route.id,progressPercent:route.progress_percent}),JSON.stringify({routeId:route.id,progressPercent:dto.progressPercent})]);
        return rows[0];
      }
      if(dto.routeId) throw new BadRequestException('routeId is only supported for multi-department tasks');
      const a=await m.query('SELECT 1 FROM public.task_assignments WHERE task_id=$1 AND user_id=$2 AND is_active=true',[id,actor.id]);
      if(t.responsible_user_id!==actor.id && !a.length && actor.id!==t.created_by && actor.id!==t.assigned_by) throw new ForbiddenException('Not assigned');
      if(['COMPLETED','CANCELLED'].includes(t.status)) throw new BadRequestException('Closed task');
      const rows=await m.query(`INSERT INTO public.task_progress(task_id,user_id,progress_percent,content,difficulties,proposed_solution,created_at) VALUES ($1,$2,$3,$4,$5,$6,NOW()) RETURNING *`,[id,actor.id,dto.progressPercent,dto.content??null,dto.difficulties??null,dto.proposedSolution??null]);
      await m.query('UPDATE public.tasks SET progress_percent=$2, updated_at=NOW() WHERE id=$1',[id,dto.progressPercent]);
      await m.query('INSERT INTO public.task_history(task_id,action,performed_by,old_value,new_value,created_at) VALUES ($1,$2,$3,$4,$5,NOW())',[id,'PROGRESS',actor.id,JSON.stringify(t.progress_percent),JSON.stringify(dto.progressPercent)]);
      return rows[0];
    });
  }
  async complete(actor: Actor, id: string) {
    return this.db.transaction(async m => {
      const task = await this.task(m, actor, id, true);
      this.assertManager(actor, task);
      if (!task.is_multi_department) throw new BadRequestException('Manual completion is only supported for multi-department tasks');
      if (['COMPLETED', 'CANCELLED'].includes(task.status)) throw new BadRequestException('Closed task');
      const rows = await m.query(`UPDATE public.tasks SET status='COMPLETED',completed_at=NOW(),updated_at=NOW() WHERE id=$1 RETURNING *`, [id]);
      await m.query(`INSERT INTO public.task_history(task_id,action,performed_by,old_value,new_value,created_at) VALUES($1,'COMPLETE',$2,$3,$4,NOW())`,
        [id, actor.id, JSON.stringify(task.status), JSON.stringify('COMPLETED')]);
      return rows[0];
    });
  }
  async comment(actor:Actor,id:string,dto:CommentDto) {
    const t=await this.task(this.db.manager,actor,id);
    await this.canRead(this.db.manager,actor,t);
    if(dto.parentCommentId) {
      const exists=await this.db.query('SELECT 1 FROM public.task_comments WHERE id=$1 AND task_id=$2',[dto.parentCommentId,id]);
      if(!exists.length) throw new BadRequestException('Parent comment not in task');
    }
    return this.db.transaction(async m=>{
      const rows=await m.query('INSERT INTO public.task_comments(task_id,user_id,parent_comment_id,content,created_at) VALUES($1,$2,$3,$4,NOW()) RETURNING *',[t.id,actor.id,dto.parentCommentId??null,dto.content]);
      const assignees=await m.query('SELECT user_id FROM public.task_assignments WHERE task_id=$1 AND is_active=true',[t.id]);
      const commenters=await m.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2',[actor.id,this.org(actor)]);
      if(!commenters.length) throw new NotFoundException('Comment author not found');
      await notifyUsers(m,{actorId:actor.id,taskId:t.id,recipientIds:[t.created_by,t.assigned_by,t.responsible_user_id,...assignees.map((r:any)=>r.user_id)],
        type:NotificationType.TASK_COMMENT,title:'Bình luận mới trong công việc',content:`${commenters[0].full_name}\n - Bình luận: ${dto.content.slice(0,200)}`});
      return rows[0];
    });
  }
  async children(actor:Actor,id:string,table:typeof allowedChildTables[number]) {
    if(!allowedChildTables.includes(table)) throw new BadRequestException('Invalid table');
    await this.get(actor,id);
    const sort=table==='task_assignments'?'assigned_at':'created_at';
    return this.db.query(`SELECT * FROM public.${table} WHERE task_id=$1 ORDER BY ${sort} DESC LIMIT 200`,[id]);
  }
  async statistics(actor:Actor, q: Partial<QueryTasksDto> = {}) {
    const {where,params}=await this.buildFilters(actor,q);
    const rows=await this.db.query(`SELECT t.status,count(*)::int AS count FROM public.tasks t WHERE ${where} GROUP BY t.status ORDER BY t.status`,params);
    const overdue=await this.db.query(`SELECT count(*)::int AS count FROM public.tasks t WHERE ${where} AND t.due_date<CURRENT_DATE AND t.status NOT IN ('COMPLETED','CANCELLED')`,params);
    return {byStatus:rows,overdue:overdue[0].count};
  }
  async report(actor:Actor, q: Partial<QueryTasksDto> & {groupBy?: 'department'|'responsible'}) {
    const {groupBy='department',...filters}=q;
    const {where,params}=await this.buildFilters(actor,filters);
    const byDept=groupBy==='department';
    const key='task_group.id';
    const join=byDept
      ?'LEFT JOIN public.departments g ON g.id=task_group.id'
      :'LEFT JOIN public.users g ON g.id=task_group.id';
    const name=byDept?'g.name':'g.full_name';
    const routeFilters: string[] = [];
    if (q.departmentId) {
      params.push(q.departmentId);
      routeFilters.push(`r.department_id=$${params.length}`);
    }
    if (q.responsibleUserId) {
      params.push(q.responsibleUserId);
      routeFilters.push(`r.responsible_user_id=$${params.length}`);
    }
    const routeWhere=routeFilters.length ? ` AND ${routeFilters.join(' AND ')}` : '';
    const routeKey=byDept?'r.department_id':'r.responsible_user_id';
    const legacyKey=byDept?'t.department_id':'t.responsible_user_id';
    const data=await this.db.query(`SELECT ${key} AS "groupId", ${name} AS "groupName",
      count(*)::int AS total,
      count(*) FILTER (WHERE t.status='NEW')::int AS "new",
      count(*) FILTER (WHERE t.status='ASSIGNED')::int AS assigned,
      count(*) FILTER (WHERE t.status='IN_PROGRESS')::int AS "inProgress",
      count(*) FILTER (WHERE t.status='PENDING_REVIEW')::int AS "pendingReview",
      count(*) FILTER (WHERE t.status='COMPLETED')::int AS completed,
      count(*) FILTER (WHERE t.status='CANCELLED')::int AS cancelled,
      count(*) FILTER (WHERE t.due_date<CURRENT_DATE AND t.status NOT IN ('COMPLETED','CANCELLED'))::int AS overdue,
      COALESCE(round(avg(t.progress_percent),1),0)::float AS "avgProgress"
      FROM public.tasks t
      JOIN LATERAL (
        SELECT DISTINCT ${routeKey} AS id FROM public.task_workflow_routes r
        WHERE t.is_multi_department AND r.task_id=t.id AND r.is_multi_department
          AND r.route_status IN ('PENDING','ACCEPTED')${routeWhere}
        UNION ALL SELECT ${legacyKey} AS id WHERE NOT t.is_multi_department
      ) task_group ON TRUE
      ${join} WHERE ${where}
      GROUP BY ${key}, ${name} ORDER BY total DESC, ${name} NULLS LAST`,params);
    return {groupBy,data};
  }
  async publicDepartmentReport(
    query: Pick<QueryTasksDto, 'startDateFrom' | 'startDateTo' | 'dueDateFrom' | 'dueDateTo'> = {},
  ) {
    const validateDateRange = (from: string | undefined, to: string | undefined, label: string) => {
      if (from && to && Date.parse(from) > Date.parse(to)) {
        throw new BadRequestException(`${label}From must not be after ${label}To`);
      }
    };
    validateDateRange(query.startDateFrom, query.startDateTo, 'startDate');
    validateDateRange(query.dueDateFrom, query.dueDateTo, 'dueDate');

    const params: string[] = [];
    const filters: string[] = [];
    const addDateFilter = (column: string, operator: '>=' | '<=', value?: string) => {
      if (!value) return;
      params.push(value);
      filters.push(`unit.${column} ${operator} $${params.length}::date`);
    };
    addDateFilter('start_date', '>=', query.startDateFrom);
    addDateFilter('start_date', '<=', query.startDateTo);
    addDateFilter('due_date', '>=', query.dueDateFrom);
    addDateFilter('due_date', '<=', query.dueDateTo);

    const data = await this.db.query(`
      WITH public_task_units AS (
        SELECT
          t.organization_id,
          t.department_id,
          t.status AS report_status,
          t.progress_percent,
          t.start_date,
          t.due_date
        FROM public.tasks t
        WHERE t.is_multi_department = FALSE
          AND t.is_confidential = FALSE

        UNION ALL

        SELECT
          t.organization_id,
          r.department_id,
          r.work_status AS report_status,
          r.progress_percent,
          t.start_date,
          t.due_date
        FROM public.tasks t
        JOIN public.task_workflow_routes r
          ON r.task_id = t.id
          AND r.is_multi_department = TRUE
          AND r.route_status IN ('PENDING', 'ACCEPTED')
        WHERE t.is_multi_department = TRUE
          AND t.is_confidential = FALSE
      )
      SELECT
        o.id AS "organizationId",
        o.name AS "organizationName",
        d.id AS "departmentId",
        COALESCE(d.name, 'Chưa phân phòng ban') AS "departmentName",
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE unit.report_status = 'NEW')::int AS "new",
        COUNT(*) FILTER (WHERE unit.report_status = 'ASSIGNED')::int AS assigned,
        COUNT(*) FILTER (WHERE unit.report_status = 'IN_PROGRESS')::int AS "inProgress",
        COUNT(*) FILTER (WHERE unit.report_status = 'PENDING_REVIEW')::int AS "pendingReview",
        COUNT(*) FILTER (WHERE unit.report_status = 'COMPLETED')::int AS completed,
        COUNT(*) FILTER (WHERE unit.report_status = 'CANCELLED')::int AS cancelled,
        COUNT(*) FILTER (
          WHERE unit.due_date < CURRENT_DATE
            AND unit.report_status NOT IN ('COMPLETED', 'CANCELLED')
        )::int AS overdue,
        COALESCE(ROUND(AVG(unit.progress_percent), 1), 0)::float AS "avgProgress"
      FROM public_task_units unit
      JOIN public.organizations o ON o.id = unit.organization_id
      LEFT JOIN public.departments d ON d.id = unit.department_id
      WHERE o.is_active = TRUE
        ${filters.length ? `AND ${filters.join(' AND ')}` : ''}
      GROUP BY o.id, o.name, d.id, d.name
      ORDER BY o.name, d.name NULLS LAST
    `, params);
    return { generatedAt: new Date().toISOString(), data };
  }
}
