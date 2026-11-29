import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { CreateTaskDto } from './dto/tasks.dto';
import { TaskSecurityService } from './security/task-security.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import type { DataSource, EntityManager } from 'typeorm';
import type { MailService } from '../mail/mail.service';
import { STORAGE_DIR, TEMP_DIR } from '../documents/file-storage';

describe('creating tasks with department routing', () => {
  it('requires TASK_ASSIGN as well as TASK_CREATE only when departments are supplied', async () => {
    const actor = { id: 'issuer', organizationId: 'org', departmentId: null, roles: [] };
    const requirePermission = vi.fn(async (_actor, permission: string) => {
      if (permission === 'TASK_ASSIGN') throw new ForbiddenException();
    });
    const create = vi.fn().mockResolvedValue({ id: 'task' });
    const controller = new TasksController(
      { create } as unknown as TasksService,
      { actor: vi.fn().mockResolvedValue(actor), requirePermission } as unknown as TaskSecurityService,
    );
    const user = {} as AuthUser;
    await controller.create(user, { title: 'Task', organizationId: 'org' });
    await expect(controller.create(user, { title: 'Task', organizationId: 'org', departmentIds: [randomUUID()] })).rejects.toBeInstanceOf(ForbiddenException);
    expect(create).toHaveBeenCalledTimes(1);
    expect(requirePermission.mock.calls.map(call => call[1])).toEqual(['TASK_CREATE', 'TASK_CREATE', 'TASK_ASSIGN']);
  });

  it.each([null, [], ['not-a-uuid'], (() => { const id = randomUUID(); return [id, id]; })()])(
    'rejects invalid departmentIds %j',
    async departmentIds => {
      const dto = plainToInstance(CreateTaskDto, { title: 'Task', organizationId: randomUUID(), departmentIds });
      expect((await validate(dto)).some(error => error.property === 'departmentIds')).toBe(true);
    },
  );

  it.each([null, 'invalid'])('rejects invalid mainDepartmentId %j', async mainDepartmentId => {
    const dto = plainToInstance(CreateTaskDto, { title: 'Task', organizationId: randomUUID(), mainDepartmentId });
    expect((await validate(dto)).some(error => error.property === 'mainDepartmentId')).toBe(true);
  });

  it('requires a selected main department belonging to the assigned departments', async () => {
    const org = randomUUID();
    const actor = { id: randomUUID(), organizationId: org, departmentId: null, roles: [] };
    const ids = [randomUUID(), randomUUID()];
    const transaction = vi.fn();
    const service = new TasksService({ transaction } as unknown as DataSource, {} as TaskSecurityService, {} as MailService);
    const dto = { title: 'Task', organizationId: org, departmentIds: ids };
    await expect(service.create(actor, dto)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(actor, { ...dto, mainDepartmentId: randomUUID() })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(actor, { title: 'Task', organizationId: org, mainDepartmentId: ids[0] })).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('assigns the selected main role without depending on UUID casing', async () => {
    const org = randomUUID();
    const actor = { id: randomUUID(), organizationId: org, departmentId: null, roles: [] };
    const ids = [randomUUID(), randomUUID()];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM public.departments WHERE')) return ids.map(id => ({ id }));
      if (sql.includes('INSERT INTO public.tasks')) return [{ id: randomUUID(), due_date: null }];
      if (sql.includes('SELECT full_name')) return [{ full_name: 'Issuer' }];
      if (sql.includes('INSERT INTO public.task_workflow_routes')) return [{ department_role: params?.[3] }];
      return [];
    });
    const db = { transaction: (callback: (manager: EntityManager) => Promise<unknown>) => callback({ query } as unknown as EntityManager) } as unknown as DataSource;
    const service = new TasksService(db, {} as TaskSecurityService, {} as MailService);
    const result = await service.create(actor, { title: 'Task', organizationId: org, departmentIds: ids, mainDepartmentId: ids[1].toUpperCase() });
    expect(result.routes.map((route: { department_role: string }) => route.department_role)).toEqual(['COORDINATE', 'MAIN']);
  });

  it('removes the stored source and temporary file if the transaction fails', async () => {
    const org = randomUUID();
    const actor = { id: randomUUID(), organizationId: org, departmentId: null, roles: [] };
    const path = join(TEMP_DIR, `${randomUUID()}.tmp`);
    const bytes = Buffer.from('%PDF-1.4 source rollback');
    await writeFile(path, bytes);
    const file: Express.Multer.File = {
      fieldname: 'file', originalname: 'source.pdf', encoding: '7bit', mimetype: 'application/pdf',
      size: bytes.length, path, destination: TEMP_DIR, filename: '', buffer: Buffer.alloc(0), stream: Readable.from(bytes),
    };
    let storageKey: string | undefined;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('INSERT INTO public.tasks')) return [{ id: randomUUID() }];
      if (sql.includes('INSERT INTO public.task_source_files')) {
        storageKey = params?.[3] as string;
        throw new Error('Database insert failed');
      }
      return [];
    });
    const db = { transaction: (callback: (manager: EntityManager) => Promise<unknown>) => callback({ query } as unknown as EntityManager) } as unknown as DataSource;
    const service = new TasksService(db, {} as TaskSecurityService, {} as MailService);

    await expect(service.create(actor, { title: 'Task', organizationId: org }, file)).rejects.toThrow('Database insert failed');
    if (!storageKey) throw new Error('Source file was not stored');
    await expect(access(join(STORAGE_DIR, storageKey))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
