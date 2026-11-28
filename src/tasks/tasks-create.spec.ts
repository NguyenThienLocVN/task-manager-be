import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { CreateTaskDto } from './dto/tasks.dto';
import { TaskSecurityService } from './security/task-security.service';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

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
});
