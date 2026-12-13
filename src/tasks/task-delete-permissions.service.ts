import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { TaskActor } from './security/task-security.service';

@Injectable()
export class TaskDeletePermissionsService {
  constructor(private readonly db: DataSource) {}

  async list(actor: TaskActor) {
    return this.fetch(actor);
  }

  async set(actor: TaskActor, userId: string, enabled: boolean) {
    if (!actor.organizationId) throw new ForbiddenException('Missing actor organization');

    const updated = await this.db.query(
      `INSERT INTO public.user_task_delete_permission_overrides
         (user_id, enabled, updated_by, updated_at)
       SELECT u.id, $3, $4, NOW()
       FROM public.users u
       WHERE u.id=$1 AND u.organization_id=$2
       ON CONFLICT (user_id) DO UPDATE
         SET enabled=EXCLUDED.enabled, updated_by=EXCLUDED.updated_by, updated_at=NOW()
       RETURNING user_id`,
      [userId, actor.organizationId, enabled, actor.id],
    );
    if (!updated.length) throw new NotFoundException('Không tìm thấy người dùng trong cơ quan');

    const [permission] = await this.fetch(actor, userId);
    if (!permission) throw new NotFoundException('Không tìm thấy người dùng trong cơ quan');
    return permission;
  }

  private async fetch(actor: TaskActor, userId?: string) {
    if (!actor.organizationId) throw new ForbiddenException('Missing actor organization');
    const userFilter = userId ? 'AND u.id=$2' : '';
    const params = userId ? [actor.organizationId, userId] : [actor.organizationId];
    return this.db.query(
      `SELECT u.id AS "userId", u.username, u.full_name AS "fullName",
        u.is_active AS "isActive", u.is_locked AS "isLocked",
        inherited.has_permission AS "rolePermission",
        permission_override.enabled AS "override",
        COALESCE(permission_override.enabled, inherited.has_permission, FALSE) AS "hasTaskDeletePermission",
        permission_override.updated_by AS "updatedBy",
        permission_override.updated_at AS "updatedAt"
       FROM public.users u
       LEFT JOIN LATERAL (
         SELECT EXISTS (
           SELECT 1
           FROM public.user_roles ur
           JOIN public.roles r ON r.id=ur.role_id
           JOIN public.role_permissions rp ON rp.role_id=r.id
           JOIN public.permissions p ON p.id=rp.permission_id
           WHERE ur.user_id=u.id AND p.code='TASK_DELETE'
             AND r.is_active=true AND p.is_active=true
         ) AS has_permission
       ) inherited ON TRUE
       LEFT JOIN public.user_task_delete_permission_overrides permission_override
         ON permission_override.user_id=u.id
       WHERE u.organization_id=$1 ${userFilter}
       ORDER BY u.full_name, u.id`,
      params,
    );
  }
}
