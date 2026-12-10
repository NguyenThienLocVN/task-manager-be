import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DocumentEntity, DocumentProcessingType, DocumentStatus } from './document.entity';
import { DocumentFieldEntity } from './document-field.entity';
import { DocumentFieldDepartmentEntity } from './document-field-department.entity';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { QueryDocumentsDto } from './dto/query-documents.dto';
import { DocumentDirection } from './dto/document-direction.enum';
import { deleteStoredFile, persistFile } from './file-storage';
import type { TaskActor } from '../tasks/security/task-security.service';

const organizationScopeSql = (alias: string) => `(
  ${alias}.organization_id = :organizationId
  OR EXISTS (
    SELECT 1 FROM public.users received_user
    WHERE received_user.id = ${alias}.received_by
      AND received_user.organization_id = :organizationId
  )
  OR EXISTS (
    SELECT 1 FROM public.tasks organization_task
    WHERE organization_task.document_id = ${alias}.id
      AND organization_task.organization_id = :organizationId
  )
  OR (
    ${alias}.organization_id IS NULL
    AND (
      SELECT COUNT(*)
      FROM public.organizations legacy_organization
      WHERE legacy_organization.is_active = TRUE
    ) = 1
    AND EXISTS (
      SELECT 1
      FROM public.organizations legacy_organization
      WHERE legacy_organization.id = :organizationId
        AND legacy_organization.is_active = TRUE
    )
  )
)`;

const incomingVisibilitySql = (alias: string) => `(
  (
    ${organizationScopeSql(alias)}
    AND EXISTS (
      SELECT 1
      FROM public.user_roles viewer_role
      JOIN public.roles viewer ON viewer.id = viewer_role.role_id
      WHERE viewer_role.user_id = :actorId
        AND viewer.code IN ('QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN')
        AND viewer.is_active = TRUE
    )
  )
  OR (
    ${organizationScopeSql(alias)}
    AND EXISTS (
      SELECT 1
      FROM public.user_roles department_role
      JOIN public.roles department_leader ON department_leader.id = department_role.role_id
      WHERE department_role.user_id = :actorId
        AND department_leader.code = 'LANH_DAO_PHONG'
        AND department_leader.is_active = TRUE
    )
    AND (
      EXISTS (
        SELECT 1
        FROM public.document_field_departments field_department
        WHERE field_department.document_field_id = ${alias}.field_id
          AND field_department.department_id = :departmentId
      )
      OR EXISTS (
        SELECT 1
        FROM public.tasks assigned_task
        WHERE assigned_task.document_id = ${alias}.id
          AND assigned_task.organization_id = :organizationId
          AND (
            EXISTS (
              SELECT 1
              FROM public.task_assignments assignment
              JOIN public.user_roles issuer_role ON issuer_role.user_id = assignment.assigned_by
              JOIN public.roles issuer ON issuer.id = issuer_role.role_id
              WHERE assignment.task_id = assigned_task.id
                AND assignment.is_active = TRUE
                AND issuer.code = 'LANH_DAO_CO_QUAN'
                AND issuer.is_active = TRUE
                AND (
                  assignment.user_id = :actorId
                  OR EXISTS (
                    SELECT 1 FROM public.users department_assignee
                    WHERE department_assignee.id = assignment.user_id
                      AND department_assignee.department_id = :departmentId
                      AND department_assignee.organization_id = :organizationId
                      AND department_assignee.is_active = TRUE
                      AND department_assignee.is_locked = FALSE
                  )
                )
            )
            OR EXISTS (
              SELECT 1
              FROM public.task_workflow_routes route
              JOIN public.user_roles issuer_role ON issuer_role.user_id = route.issued_by
              JOIN public.roles issuer ON issuer.id = issuer_role.role_id
              WHERE route.task_id = assigned_task.id
                AND route.route_status IN ('PENDING', 'ACCEPTED')
                AND issuer.code = 'LANH_DAO_CO_QUAN'
                AND issuer.is_active = TRUE
                AND (
                  (route.route_type = 'DIRECT'
                    AND (route.assignee_id = :actorId OR route.department_id = :departmentId))
                  OR (route.route_type = 'DEPARTMENT' AND route.department_id = :departmentId)
                )
            )
          )
      )
    )
  )
  OR (
    ${organizationScopeSql(alias)}
    AND EXISTS (
      SELECT 1
      FROM public.user_roles specialist_role
      JOIN public.roles specialist ON specialist.id = specialist_role.role_id
      WHERE specialist_role.user_id = :actorId
        AND specialist.code = 'CHUYEN_VIEN'
        AND specialist.is_active = TRUE
    )
    AND EXISTS (
      SELECT 1
      FROM public.tasks assigned_task
      WHERE assigned_task.document_id = ${alias}.id
        AND assigned_task.organization_id = :organizationId
        AND (
          EXISTS (
            SELECT 1
            FROM public.task_assignments assignment
            JOIN public.user_roles issuer_role ON issuer_role.user_id = assignment.assigned_by
            JOIN public.roles issuer ON issuer.id = issuer_role.role_id
            WHERE assignment.task_id = assigned_task.id
              AND assignment.user_id = :actorId
              AND assignment.is_active = TRUE
              AND issuer.code IN ('LANH_DAO_CO_QUAN', 'LANH_DAO_PHONG')
              AND issuer.is_active = TRUE
          )
          OR EXISTS (
            SELECT 1
            FROM public.task_workflow_routes route
            JOIN public.user_roles issuer_role ON issuer_role.user_id = route.issued_by
            JOIN public.roles issuer ON issuer.id = issuer_role.role_id
            WHERE route.task_id = assigned_task.id
              AND route.route_status IN ('PENDING', 'ACCEPTED')
              AND route.route_type = 'DIRECT'
              AND route.assignee_id = :actorId
              AND issuer.code IN ('LANH_DAO_CO_QUAN', 'LANH_DAO_PHONG')
              AND issuer.is_active = TRUE
          )
        )
    )
  )
)`;

const visibilityParameters = (actor: TaskActor) => ({
  actorId: actor.id,
  organizationId: actor.organizationId,
  departmentId: actor.departmentId,
});

@Injectable()
export class DocumentsService {
  constructor(
    @InjectRepository(DocumentEntity) private readonly repo: Repository<DocumentEntity>,
    @InjectRepository(DocumentFieldEntity) private readonly fieldRepo: Repository<DocumentFieldEntity>,
    @InjectRepository(DocumentFieldDepartmentEntity)
    private readonly fieldDepartmentRepo: Repository<DocumentFieldDepartmentEntity>,
  ) {}

  async create(actor: TaskActor, dto: CreateDocumentDto, file?: Express.Multer.File) {
    let stored: Awaited<ReturnType<typeof persistFile>> | undefined;
    try {
      if (file) stored = await persistFile(file);
      const doc = this.repo.create(Object.assign({}, dto, {
        organizationId: actor.organizationId,
        receivedBy: actor.id,
        processingType: dto.processingType ?? DocumentProcessingType.NEEDS_PROCESSING,
        status: dto.status ?? DocumentStatus.RECEIVED,
        fileName: stored?.name ?? null,
        storageKey: stored?.key ?? null,
        mimeType: stored?.mime ?? null,
        fileSize: stored?.size ?? null,
      }));
      const saved = await this.repo.save(doc);
      saved.fileUrl = stored ? `/api/documents/${saved.id}/file` : null;
      return await this.repo.save(saved);
    } catch (error) {
      if (stored) await deleteStoredFile(stored.key);
      throw error;
    } finally {
      if (file) await deleteStoredFileTemp(file.path);
    }
  }

  async list(
    query: QueryDocumentsDto,
    actor: TaskActor,
    direction = query.direction ?? DocumentDirection.INCOMING,
  ) {
    const { page, limit, search, status, fieldId, processingType } = query;
    const qb = this.repo.createQueryBuilder('d');
    if (direction === DocumentDirection.INCOMING) {
      qb.andWhere(incomingVisibilitySql('d'), visibilityParameters(actor));
    } else {
      qb.andWhere(
        `EXISTS (
          SELECT 1
          FROM public.tasks t
          WHERE t.document_id = d.id
            AND t.organization_id = :organizationId
            AND (
              t.created_by = :actorId
              OR t.assigned_by = :actorId
              OR EXISTS (
                SELECT 1 FROM public.task_history h
                WHERE h.task_id = t.id
                  AND h.performed_by = :actorId
                  AND h.action = 'SUBMIT_REVIEW'
              )
            )
        )`,
        { actorId: actor.id, organizationId: actor.organizationId },
      );
    }
    if (search) qb.andWhere('(d.title ILIKE :q OR d.documentNo ILIKE :q OR d.issuingAgency ILIKE :q)', { q: `%${search}%` });
    if (status) qb.andWhere('d.status = :status', { status });
    if (processingType) qb.andWhere('d.processingType = :processingType', { processingType });
    if (fieldId) qb.andWhere('d.fieldId = :fieldId', { fieldId });
    const [items, total] = await qb.orderBy('d.createdAt', 'DESC').skip((page - 1) * limit).take(limit).getManyAndCount();
    return { items, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async listFields(actor: TaskActor) {
    const fields = await this.fieldRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
    if (!fields.length) return fields;
    const mappings: Array<{ document_field_id: string; department_id: string }> =
      await this.fieldDepartmentRepo.manager.query(
        `SELECT field_department.document_field_id, field_department.department_id
        FROM public.document_field_departments field_department
        JOIN public.departments department ON department.id = field_department.department_id
        WHERE department.organization_id = $1`,
        [actor.organizationId],
      );
    const departmentsByField = new Map<string, string[]>();
    for (const mapping of mappings) {
      const departmentIds = departmentsByField.get(mapping.document_field_id) ?? [];
      departmentIds.push(mapping.department_id);
      departmentsByField.set(mapping.document_field_id, departmentIds);
    }
    return fields.map((field) =>
      Object.assign(field, { departmentIds: departmentsByField.get(field.id) ?? [] }),
    );
  }

  async setFieldDepartments(fieldId: string, departmentIds: string[], actor: TaskActor) {
    const field = await this.fieldRepo.findOneBy({ id: fieldId });
    if (!field) throw new NotFoundException('Document field not found');
    const uniqueDepartmentIds = [...new Set(departmentIds)];
    if (uniqueDepartmentIds.length) {
      const departments = await this.fieldDepartmentRepo.manager.query(
        `SELECT id FROM public.departments
        WHERE id = ANY($1::uuid[]) AND organization_id = $2 AND is_active = TRUE`,
        [uniqueDepartmentIds, actor.organizationId],
      );
      if (departments.length !== uniqueDepartmentIds.length) {
        throw new BadRequestException('All departments must be active and in your organization');
      }
    }
    await this.fieldDepartmentRepo.manager.transaction(async (manager) => {
      await manager.delete(DocumentFieldDepartmentEntity, { documentFieldId: fieldId });
      if (uniqueDepartmentIds.length) {
        await manager.insert(
          DocumentFieldDepartmentEntity,
          uniqueDepartmentIds.map((departmentId) => ({ documentFieldId: fieldId, departmentId })),
        );
      }
    });
    return { fieldId, departmentIds: uniqueDepartmentIds };
  }

  async statisticsByField(actor: TaskActor) {
    const rows = await this.fieldRepo
      .createQueryBuilder('field')
      .leftJoin(
        DocumentEntity,
        'document',
        `document.field_id = field.id AND ${incomingVisibilitySql('document')}`,
        visibilityParameters(actor),
      )
      .select('field.id', 'fieldId')
      .addSelect('field.code', 'code')
      .addSelect('field.name', 'name')
      .addSelect('COUNT(document.id)', 'documentCount')
      .groupBy('field.id')
      .addGroupBy('field.code')
      .addGroupBy('field.name')
      .orderBy('field.sort_order', 'ASC')
      .addOrderBy('field.name', 'ASC')
      .getRawMany<{ fieldId: string; code: string; name: string; documentCount: string }>();

    return rows.map((row) => ({
      fieldId: row.fieldId,
      code: row.code,
      name: row.name,
      documentCount: Number(row.documentCount),
    }));
  }

  async get(id: string, actor: TaskActor) {
    const doc = await this.repo
      .createQueryBuilder('d')
      .where('d.id = :id', { id })
      .andWhere(
        `(${incomingVisibilitySql('d')} OR EXISTS (
          SELECT 1
          FROM public.tasks outbox_task
          WHERE outbox_task.document_id = d.id
            AND outbox_task.organization_id = :organizationId
            AND (
              outbox_task.created_by = :actorId
              OR outbox_task.assigned_by = :actorId
              OR EXISTS (
                SELECT 1 FROM public.task_history outbox_history
                WHERE outbox_history.task_id = outbox_task.id
                  AND outbox_history.performed_by = :actorId
                  AND outbox_history.action = 'SUBMIT_REVIEW'
              )
            )
        ))`,
        visibilityParameters(actor),
      )
      .getOne();
    if (!doc) throw new NotFoundException('Document not found');
    return doc;
  }

  async update(id: string, dto: UpdateDocumentDto, actor: TaskActor) {
    const doc = await this.get(id, actor);
    Object.assign(doc, dto);
    return this.repo.save(doc);
  }

  async replaceFile(id: string, file: Express.Multer.File, actor: TaskActor) {
    let stored: Awaited<ReturnType<typeof persistFile>> | undefined;
    try {
      const doc = await this.get(id, actor);
      stored = await persistFile(file);
      const oldKey = doc.storageKey;
      Object.assign(doc, { storageKey: stored.key, fileName: stored.name, mimeType: stored.mime,
        fileSize: stored.size, fileUrl: `/api/documents/${id}/file` });
      const saved = await this.repo.save(doc);
      // File cleanup is best effort; a scheduled orphan cleanup is recommended.
      await deleteStoredFile(oldKey).catch(() => undefined);
      return saved;
    } catch (error) {
      if (stored) await deleteStoredFile(stored.key);
      throw error;
    } finally {
      await deleteStoredFileTemp(file.path);
    }
  }

  async delete(id: string, actor: TaskActor) {
    const doc = await this.get(id, actor);
    await this.repo.remove(doc);
    await deleteStoredFile(doc.storageKey).catch(() => undefined);
    return { deleted: true, id };
  }
}

import { unlink } from 'node:fs/promises';
async function deleteStoredFileTemp(path: string) {
  await unlink(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
}
