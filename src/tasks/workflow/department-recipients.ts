import { EntityManager } from 'typeorm';

export async function departmentRecipients(m: EntityManager, departmentId: string, organizationId: string): Promise<string[]> {
  const rows: { user_id: string }[] = await m.query(`SELECT dm.user_id
   FROM public.task_department_managers dm
   JOIN public.departments d ON d.id=dm.department_id
   JOIN public.users u ON u.id=dm.user_id
   WHERE dm.department_id=$1 AND dm.is_active=true AND d.organization_id=$2 AND d.is_active=true
   AND u.organization_id=d.organization_id AND u.is_active=true AND u.is_locked=false
   UNION
   SELECT u.id AS user_id
   FROM public.users u
   JOIN public.departments d ON d.id=u.department_id
   JOIN public.user_roles ur ON ur.user_id=u.id
   JOIN public.roles r ON r.id=ur.role_id
   WHERE d.id=$1 AND d.organization_id=$2 AND d.is_active=true
   AND u.organization_id=d.organization_id AND u.is_active=true AND u.is_locked=false
   AND r.code='LANH_DAO_PHONG' AND r.is_active=true`, [departmentId, organizationId]);
  return rows.map(row => row.user_id);
}

export function routeNotificationContent(title: string, dueDate: string | Date | null, issuerName: string): string {
  const formatted = dueDate
    ? new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }).format(new Date(dueDate))
    : 'Chưa có hạn chót';
  return `${title}\n - Người giao: ${issuerName}\n - Hạn chót: ${formatted}`;
}
