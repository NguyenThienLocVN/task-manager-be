import type { Repository } from 'typeorm';
import { DocumentEntity, DocumentProcessingType } from './document.entity';
import { DocumentDirection } from './dto/document-direction.enum';
import { QueryDocumentsDto } from './dto/query-documents.dto';
import { DocumentsService } from './documents.service';
import type { TaskActor } from '../tasks/security/task-security.service';

describe('DocumentsService mailbox filtering', () => {
  const actor: TaskActor = {
    id: 'user-id',
    organizationId: 'organization-id',
    departmentId: 'department-id',
    roles: [],
  };

  function createService(documentResult: unknown = { id: 'document-id' }) {
    const clauses: Array<{ sql: string; parameters?: Record<string, unknown> }> = [];
    const queryBuilder = {
      andWhere: vi.fn((sql: string, parameters?: Record<string, unknown>) => {
        clauses.push({ sql, parameters });
        return queryBuilder;
      }),
      where: vi.fn(() => queryBuilder),
      orderBy: vi.fn(() => queryBuilder),
      skip: vi.fn(() => queryBuilder),
      take: vi.fn(() => queryBuilder),
      getManyAndCount: vi.fn().mockResolvedValue([[], 0]),
      getOne: vi.fn().mockResolvedValue(documentResult),
    };
    const repo = {
      createQueryBuilder: vi.fn(() => queryBuilder),
    };
    const service = new DocumentsService(
      repo as unknown as Repository<DocumentEntity>,
      {} as Repository<never>,
      {} as Repository<never>,
    );

    return { service, clauses, queryBuilder };
  }

  it('filters the inbox by role, managed fields, assignments, and organization', async () => {
    const { service, clauses } = createService();

    await service.list(new QueryDocumentsDto(), actor, DocumentDirection.INCOMING);

    expect(clauses[0].sql).toContain('public.task_workflow_routes');
    expect(clauses[0].sql).toContain('public.document_field_departments');
    expect(clauses[0].sql).toContain('public.task_assignments');
    expect(clauses[0].sql).toContain("viewer.code IN ('QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN')");
    expect(clauses[0].sql).toContain("department_leader.code = 'LANH_DAO_PHONG'");
    expect(clauses[0].sql).toContain("specialist.code = 'CHUYEN_VIEN'");
    expect(clauses[0].sql).toContain("issuer.code IN ('LANH_DAO_CO_QUAN', 'LANH_DAO_PHONG')");
    expect(clauses[0].sql).toContain('d.organization_id IS NULL');
    expect(clauses[0].sql).toContain(') = 1');
    expect(clauses[0].sql).toContain('legacy_organization.is_active = TRUE');
    expect(clauses[0].parameters).toEqual({
      actorId: actor.id,
      organizationId: actor.organizationId,
      departmentId: actor.departmentId,
    });
  });

  it('filters documents by processing type when requested', async () => {
    const { service, clauses } = createService();
    const query = Object.assign(new QueryDocumentsDto(), {
      processingType: DocumentProcessingType.READ_ONLY,
    });

    await service.list(query, actor, DocumentDirection.INCOMING);

    expect(clauses).toContainEqual({
      sql: 'd.processingType = :processingType',
      parameters: { processingType: DocumentProcessingType.READ_ONLY },
    });
  });

  it('applies the same visibility policy to document details and file lookups', async () => {
    const { service, clauses, queryBuilder } = createService();

    await service.get('document-id', actor);

    expect(queryBuilder.getOne).toHaveBeenCalledOnce();
    expect(clauses[0].sql).toContain("viewer.code IN ('QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN')");
    expect(clauses[0].sql).toContain('field_department.department_id = :departmentId');
    expect(clauses[0].sql).toContain('assignment.user_id = :actorId');
    expect(clauses[0].sql).toContain('OR EXISTS');
    expect(clauses[0].sql).toContain('public.task_history outbox_history');
  });

  it('hides a document when it is outside the actor visibility scope', async () => {
    const { service } = createService(null);

    await expect(service.get('document-id', actor)).rejects.toThrow('Document not found');
  });

  it('filters the outbox by issuer or user who submitted the document for review', async () => {
    const { service, clauses } = createService();

    await service.list(new QueryDocumentsDto(), actor, DocumentDirection.OUTGOING);

    expect(clauses[0].sql).toContain('t.created_by = :actorId');
    expect(clauses[0].sql).toContain('t.assigned_by = :actorId');
    expect(clauses[0].sql).toContain("h.action = 'SUBMIT_REVIEW'");
    expect(clauses[0].parameters).toEqual({
      actorId: actor.id,
      organizationId: actor.organizationId,
    });
  });
});
