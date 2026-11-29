import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { deleteStoredFile, persistFile } from '../../documents/file-storage';
import { DelegateTaskDto, ReviewTaskDto, RouteTaskDto, SubmitTaskDto } from './workflow.dto';
import { notifyUsers, NotificationType } from '../../notifications/notification.helper';
import { TaskSecurityService, type TaskActor as Actor } from '../security/task-security.service';
import { departmentRecipients, routeNotificationContent } from './department-recipients';
@Injectable()
export class WorkflowService {
 constructor(private readonly db:DataSource, private readonly security:TaskSecurityService){}
 private readonly logger = new Logger(WorkflowService.name);
 private org(a:Actor){if(!a?.id||!a.organizationId) throw new ForbiddenException('Missing identity / organization');return a.organizationId;}
 private async task(m:EntityManager,a:Actor,id:string){
  const rows=await m.query('SELECT * FROM public.tasks WHERE id=$1 AND organization_id=$2 FOR UPDATE',[id,this.org(a)]);
  if(!rows.length)throw new NotFoundException('Task not found');return rows[0];
 }
 private async isDeptManager(m:EntityManager,a:Actor,dept:string){
  const r=await m.query(`SELECT 1 FROM public.task_department_managers dm JOIN public.departments d ON d.id=dm.department_id
   WHERE dm.department_id=$1 AND dm.user_id=$2 AND dm.is_active=true AND d.organization_id=$3 LIMIT 1`,[dept,a.id,this.org(a)]);
  if(r.length)return true;
  if(a.departmentId!==dept)return false;
  const role=await m.query(`SELECT 1 FROM public.user_roles ur
   JOIN public.roles r ON r.id=ur.role_id
   JOIN public.users u ON u.id=ur.user_id
   WHERE ur.user_id=$1 AND r.code='LANH_DAO_PHONG' AND r.is_active=true
   AND u.department_id=$2 AND u.organization_id=$3 AND u.is_active=true AND u.is_locked=false LIMIT 1`,
  [a.id,dept,this.org(a)]);
  return !!role.length;
 }
 private async validDept(m:EntityManager,a:Actor,id:string){
  const r=await m.query('SELECT 1 FROM public.departments WHERE id=$1 AND organization_id=$2 AND is_active=true',[id,this.org(a)]);
  if(!r.length)throw new BadRequestException('Invalid department');
 }
 private async validUser(m:EntityManager,a:Actor,id:string,dept:string){
  const r=await m.query('SELECT 1 FROM public.users WHERE id=$1 AND organization_id=$2 AND department_id=$3 AND is_active=true AND is_locked=false',[id,this.org(a),dept]);
  if(!r.length)throw new BadRequestException('Assignee must be active user in target department');
 }
 private issuer(a:Actor,t:any){return a.id===t.created_by || a.id===t.assigned_by;}
 private async history(m:EntityManager,taskId:string,actorId:string,action:string,oldValue:any,newValue:any){
  await m.query('INSERT INTO public.task_history(task_id,action,performed_by,old_value,new_value,created_at) VALUES($1,$2,$3,$4,$5,NOW())',
  [taskId,action,actorId,oldValue==null?null:JSON.stringify(oldValue),newValue==null?null:JSON.stringify(newValue)]);
 }
 private async activeRoute(m:EntityManager,id:string,routeId?:string,shared=false){
  if(shared && !routeId)throw new BadRequestException('routeId required for a multi-department task');
  if(!shared && routeId)throw new BadRequestException('routeId is only supported for multi-department tasks');
  const rows=await m.query(`SELECT * FROM public.task_workflow_routes WHERE task_id=$1 AND route_status IN ('PENDING','ACCEPTED') ${routeId ? 'AND id=$2' : ''} ORDER BY issued_at DESC, id DESC LIMIT 1 FOR UPDATE`,routeId ? [id,routeId] : [id]);
  return rows[0]??null;
 }
 async route(a:Actor,id:string,dto:RouteTaskDto){return this.db.transaction(async m=>{
  const t=await this.task(m,a,id);if(!this.issuer(a,t))throw new ForbiddenException('Only issuer can route');
  if(t.is_multi_department)throw new BadRequestException('Cannot replace routes of a multi-department task');
  if(!['NEW','ASSIGNED','IN_PROGRESS'].includes(t.status))throw new BadRequestException('Task cannot be routed');
  const existing=await this.activeRoute(m,id);
  if(existing && existing.route_status==='ACCEPTED') throw new BadRequestException('Không thể thay đổi tuyến đã tiếp nhận qua API này');
  await this.validDept(m,a,dto.departmentId);
  if(dto.routeType==='DIRECT'){
   if(!dto.assigneeId)throw new BadRequestException('assigneeId required');
   await this.validUser(m,a,dto.assigneeId,dto.departmentId);
  }else if(dto.assigneeId)throw new BadRequestException('Department route must not include assigneeId');
  await m.query(`UPDATE public.task_workflow_routes SET route_status='SUPERSEDED' WHERE task_id=$1 AND route_status IN ('PENDING','ACCEPTED')`,[id]);
  await m.query('UPDATE public.task_assignments SET is_active=false WHERE task_id=$1 AND is_active=true',[id]);
  const rows=await m.query(`INSERT INTO public.task_workflow_routes(task_id,route_type,department_id,assignee_id,issued_by,note,department_role)
   VALUES($1,$2,$3,$4,$5,$6,'MAIN') RETURNING *`,[id,dto.routeType,dto.departmentId,dto.assigneeId??null,a.id,dto.note??null]);
  await m.query(`UPDATE public.tasks SET department_id=$2,responsible_user_id=$3,status='ASSIGNED',updated_at=now()
   WHERE id=$1`,[id,dto.departmentId,dto.routeType==='DIRECT'?dto.assigneeId:null]);
  if(dto.routeType==='DIRECT')await m.query(`INSERT INTO public.task_assignments(task_id,user_id,assignment_type,assigned_by,assigned_at,note,is_active)
   VALUES($1,$2,'MAIN',$3,now(),$4,true)`,[id,dto.assigneeId,a.id,dto.note??null]);
  await this.history(m,id,a.id,'ROUTE',t.status,dto.routeType+':'+dto.departmentId+':'+(dto.assigneeId??''));
  const recipients=dto.routeType==='DIRECT'?[dto.assigneeId]:await departmentRecipients(m,dto.departmentId,this.org(a));
  const issuers=await m.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2',[a.id,this.org(a)]);
  if(!issuers.length)throw new NotFoundException('Issuer not found');
  const content=routeNotificationContent(t.title,t.due_date,issuers[0].full_name);
  await notifyUsers(m,{actorId:a.id,taskId:id,recipientIds:recipients,type:NotificationType.TASK_ROUTED,title:'Bạn được giao công việc mới',content});
  return rows[0];
 });}
 async accept(a:Actor,id:string,routeId?:string,note?:string){return this.db.transaction(async m=>{
  const t=await this.task(m,a,id);const r=await this.activeRoute(m,id,routeId,t.is_multi_department);
  if(!r || r.route_status!=='PENDING')throw new BadRequestException('No pending route');
  const allowed=r.route_type==='DIRECT'?r.assignee_id===a.id:await this.isDeptManager(m,a,r.department_id);
  if(!allowed)throw new ForbiddenException('Vui lòng tiếp nhận công việc trước.');
  await m.query(`UPDATE public.task_workflow_routes SET route_status='ACCEPTED',accepted_by=$2,accepted_at=now() WHERE id=$1`,[r.id,a.id]);
  if(r.route_type==='DIRECT')await m.query(`UPDATE public.tasks SET status='IN_PROGRESS',updated_at=now() WHERE id=$1`,[id]);
  const accepted=t.is_multi_department
   ? {routeId:r.id,status:'ACCEPTED',...(note != null ? {note} : {})}
   : note != null ? {status:'ACCEPTED',note} : 'ACCEPTED';
  await this.history(m,id,a.id,'ACCEPT',t.is_multi_department?{routeId:r.id,status:'PENDING'}:r.route_type,accepted);
  const acceptors=await m.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2',[a.id,this.org(a)]);
  if(!acceptors.length)throw new NotFoundException('Acceptor not found');
  await notifyUsers(m,{actorId:a.id,taskId:id,recipientIds:[t.created_by,t.assigned_by],type:NotificationType.TASK_ACCEPTED,title:'Công việc đã được tiếp nhận',content:`${acceptors[0].full_name} đã tiếp nhận công việc: ${t.title}`});
  return {accepted:true,routeId:r.id};
 });}
 async delegate(a:Actor,id:string,dto:DelegateTaskDto){return this.db.transaction(async m=>{
  const t=await this.task(m,a,id);const r=await this.activeRoute(m,id,dto.routeId,t.is_multi_department);
  if(!r || r.route_type!=='DEPARTMENT'||r.route_status!=='ACCEPTED')throw new BadRequestException('Department route must be accepted first');
  if(!(await this.isDeptManager(m,a,r.department_id)))throw new ForbiddenException('Department manager required');
  if(t.is_multi_department && !['ASSIGNED','IN_PROGRESS'].includes(r.work_status))throw new BadRequestException('Department route cannot be delegated');
  await this.validUser(m,a,dto.assigneeId,r.department_id);
  if(t.is_multi_department){
   await m.query('UPDATE public.task_assignments SET is_active=false WHERE task_id=$1 AND route_id=$2 AND is_active=true',[id,r.id]);
   await m.query(`INSERT INTO public.task_assignments(task_id,user_id,assignment_type,assigned_by,assigned_at,note,is_active,route_id) VALUES($1,$2,'MAIN',$3,NOW(),$4,true,$5)`,[id,dto.assigneeId,a.id,dto.note??null,r.id]);
   await m.query(`UPDATE public.task_workflow_routes SET responsible_user_id=$2,work_status='ASSIGNED' WHERE id=$1`,[r.id,dto.assigneeId]);
  }else{
   await m.query('UPDATE public.task_assignments SET is_active=false WHERE task_id=$1 AND is_active=true',[id]);
   await m.query(`INSERT INTO public.task_assignments(task_id,user_id,assignment_type,assigned_by,assigned_at,note,is_active) VALUES($1,$2,'MAIN',$3,NOW(),$4,true)`,[id,dto.assigneeId,a.id,dto.note??null]);
   await m.query(`UPDATE public.tasks SET responsible_user_id=$2,updated_at=now(),status='ASSIGNED' WHERE id=$1`,[id,dto.assigneeId]);
  }
  await this.history(m,id,a.id,'DELEGATE',t.is_multi_department ? {routeId:r.id,responsibleUserId:r.responsible_user_id} : t.responsible_user_id,t.is_multi_department ? {routeId:r.id,responsibleUserId:dto.assigneeId} : dto.assigneeId);
  await notifyUsers(m,{actorId:a.id,taskId:id,recipientIds:[dto.assigneeId],type:NotificationType.TASK_DELEGATED,title:'Bạn được phân công công việc',content:t.title+(dto.note?': '+dto.note:'')});
  return {taskId:id,responsibleUserId:dto.assigneeId};
 });}
 async submit(a:Actor,id:string,dto:SubmitTaskDto,file?:Express.Multer.File){
  let stored: Awaited<ReturnType<typeof persistFile>> | undefined;
  let previousStorageKey: string | undefined;
  try {
   const result=await this.db.transaction(async m=>{
    const t=await this.task(m,a,id);const r=await this.activeRoute(m,id,dto.routeId,t.is_multi_department);
    if(!r||r.route_status!=='ACCEPTED'||(t.is_multi_department?r.responsible_user_id:t.responsible_user_id)!==a.id)throw new ForbiddenException('Cần tiếp nhận công việc trước khi trình kết quả');
    if(!['ASSIGNED','IN_PROGRESS'].includes(t.is_multi_department?r.work_status:t.status))throw new BadRequestException('Invalid task status');
    if(file){
     stored=await persistFile(file, true);
     const previous=await m.query(
      t.is_multi_department
       ? 'DELETE FROM public.task_result_files WHERE task_id=$1 AND route_id=$2 RETURNING storage_key'
       : 'DELETE FROM public.task_result_files WHERE task_id=$1 AND route_id IS NULL RETURNING storage_key',
      t.is_multi_department ? [id,r.id] : [id],
     );
     previousStorageKey=previous[0]?.storage_key;
     if(t.is_multi_department) await m.query(
      `INSERT INTO public.task_result_files
       (id,task_id,uploaded_by,file_name,storage_key,mime_type,file_size,created_at,route_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,NOW(),$8)`,
      [randomUUID(),id,a.id,stored.name,stored.key,stored.mime,stored.size,r.id],
     );
     else await m.query(
      `INSERT INTO public.task_result_files
       (id,task_id,uploaded_by,file_name,storage_key,mime_type,file_size,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,NOW())`,
      [randomUUID(),id,a.id,stored.name,stored.key,stored.mime,stored.size],
     );
    }
    if(t.is_multi_department) await m.query(`UPDATE public.task_workflow_routes SET work_status='PENDING_REVIEW',result=COALESCE($2,result) WHERE id=$1`,[r.id,dto.result??null]);
    else await m.query(`UPDATE public.tasks SET status='PENDING_REVIEW',result=COALESCE($2,result),updated_at=now() WHERE id=$1`,[id,dto.result??null]);
    await this.history(m,id,a.id,'SUBMIT_REVIEW',t.is_multi_department?{routeId:r.id,status:r.work_status}:t.status,t.is_multi_department?{routeId:r.id,status:'PENDING_REVIEW'}:'PENDING_REVIEW');
    const submitters=await m.query('SELECT full_name FROM public.users WHERE id=$1 AND organization_id=$2',[a.id,this.org(a)]);
    if(!submitters.length)throw new NotFoundException('Submitter not found');
    await notifyUsers(m,{actorId:a.id,taskId:id,recipientIds:[t.created_by,t.assigned_by],type:NotificationType.TASK_SUBMITTED,title:'Công việc chờ duyệt',content:`${submitters[0].full_name} trình gửi kết quả công việc: ${t.title}${dto.result?`\nLời nhắn: ${dto.result}`:''}`});
    return {status:'PENDING_REVIEW'};
   });
   if(previousStorageKey){
    await deleteStoredFile(previousStorageKey).catch(()=>{
     this.logger.warn('Unable to remove the replaced task result file');
    });
   }
   return result;
  } catch(error) {
   if(stored) await deleteStoredFile(stored.key);
   throw error;
  } finally {
   if(file) await unlink(file.path).catch((error:NodeJS.ErrnoException)=>{
    if(error.code!=='ENOENT') throw error;
   });
  }
 }
 async review(a:Actor,id:string,dto:ReviewTaskDto){return this.db.transaction(async m=>{
  const t=await this.task(m,a,id);
  if(!t.is_multi_department && dto.routeId)throw new BadRequestException('routeId is only supported for multi-department tasks');
  const r=t.is_multi_department?await this.activeRoute(m,id,dto.routeId,true):null;
  if(t.is_multi_department && !r)throw new NotFoundException('Route not found');
  const canReview=this.issuer(a,t)
   || ((t.is_multi_department?r.department_id:t.department_id) && await this.isDeptManager(m,a,t.is_multi_department?r.department_id:t.department_id))
   || await this.security.requirePermission(a,'TASK_APPROVE').then(()=>true,(error:unknown)=>{
    if(error instanceof ForbiddenException)return false;
    throw error;
   });
  if(!canReview)throw new ForbiddenException('Only issuer, department manager or TASK_APPROVE holder can review');
  if((t.is_multi_department?r.work_status:t.status)!=='PENDING_REVIEW')throw new BadRequestException('Task is not pending review');
  const status=dto.decision==='APPROVE'?'COMPLETED':'IN_PROGRESS';
  if(t.is_multi_department) {
   await m.query(`UPDATE public.task_workflow_routes SET work_status=$2,progress_percent=CASE WHEN $2::varchar='COMPLETED' THEN 100 ELSE progress_percent END WHERE id=$1`,[r.id,status]);
   await m.query(`UPDATE public.tasks SET progress_percent=(SELECT COALESCE(AVG(progress_percent),0) FROM public.task_workflow_routes WHERE task_id=$1 AND is_multi_department AND route_status IN ('PENDING','ACCEPTED')),updated_at=NOW() WHERE id=$1`,[id]);
  }
  else await m.query(`UPDATE public.tasks SET status=$2::varchar,progress_percent=CASE WHEN $2::varchar='COMPLETED' THEN 100 ELSE progress_percent END,
  completed_at=CASE WHEN $2::varchar='COMPLETED' THEN now() ELSE NULL END,updated_at=now() WHERE id=$1`,[id,status]);
  await this.history(m,id,a.id,dto.decision,t.is_multi_department?{routeId:r.id,status:r.work_status}:t.status,t.is_multi_department?{routeId:r.id,status,comment:dto.comment??null}:status+(dto.comment?': '+dto.comment:''));
  await notifyUsers(m,{actorId:a.id,taskId:id,recipientIds:[t.is_multi_department?r.responsible_user_id:t.responsible_user_id],type:dto.decision==='APPROVE'?NotificationType.TASK_APPROVED:NotificationType.TASK_REJECTED,
   title:dto.decision==='APPROVE'?'Công việc đã được duyệt':'Công việc bị yêu cầu làm lại',content:`Công việc: ${t.title} - Lời nhắn${dto.comment?': '+dto.comment:''}`});
  return {status,decision:dto.decision};
 });}
 async routes(a:Actor,id:string){
  const canViewAll=await this.security.hasAnyPermission(a,['TASK_VIEW_ALL']);
  const t=canViewAll
   ?await this.db.query('SELECT * FROM public.tasks WHERE id=$1',[id])
   :await this.db.query('SELECT * FROM public.tasks WHERE id=$1 AND organization_id=$2',[id,this.org(a)]);
  if(!t.length)throw new NotFoundException();
  if(!canViewAll){
   const row=t[0];const participant=row.created_by===a.id||row.assigned_by===a.id||row.responsible_user_id===a.id;
   const assigned=await this.db.query('SELECT 1 FROM public.task_assignments WHERE task_id=$1 AND user_id=$2 AND is_active=true',[id,a.id]);
   const manager=row.department_id ? await this.isDeptManager(this.db.manager,a,row.department_id):false;
   const departmentViewer=await this.security.canViewDepartment(a,row.department_id);
   let sharedAccess=false;
   if(row.is_multi_department){
    const ownDepartment=await this.security.canViewDepartment(a,a.departmentId);
    const visible=await this.db.query(`SELECT 1 FROM public.task_workflow_routes r
     WHERE r.task_id=$1 AND r.is_multi_department AND r.route_status IN ('PENDING','ACCEPTED')
     AND (EXISTS(SELECT 1 FROM public.task_department_managers dm WHERE dm.department_id=r.department_id AND dm.user_id=$2 AND dm.is_active=true)
      OR ($3::boolean AND r.department_id=$4)) LIMIT 1`,[id,a.id,ownDepartment,a.departmentId]);
    sharedAccess=!!visible.length;
   }
   if(!participant&&!assigned.length&&!manager&&!departmentViewer&&!sharedAccess)throw new ForbiddenException();
  }
  return this.db.query('SELECT * FROM public.task_workflow_routes WHERE task_id=$1 ORDER BY issued_at DESC',[id]);
 }
 async inbox(a:Actor){
  return this.db.query(`SELECT r.*,t.title,t.due_date FROM public.task_workflow_routes r
  JOIN public.tasks t ON t.id=r.task_id
  WHERE t.organization_id=$1 AND r.route_status='PENDING' AND (
   (r.route_type='DIRECT' AND r.assignee_id=$2) OR
   (r.route_type='DEPARTMENT' AND (EXISTS(SELECT 1 FROM public.task_department_managers dm
    WHERE dm.department_id=r.department_id AND dm.user_id=$2 AND dm.is_active=true)
    OR EXISTS(SELECT 1 FROM public.users u JOIN public.user_roles ur ON ur.user_id=u.id JOIN public.roles role ON role.id=ur.role_id
     WHERE u.id=$2 AND u.organization_id=$1 AND u.department_id=r.department_id AND u.is_active=true AND u.is_locked=false
     AND role.code='LANH_DAO_PHONG' AND role.is_active=true))))
  ORDER BY r.issued_at DESC LIMIT 100`,[this.org(a),a.id]);
 }
}
