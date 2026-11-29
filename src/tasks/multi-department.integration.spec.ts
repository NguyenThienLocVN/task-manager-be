import { BadRequestException, ForbiddenException, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { deleteStoredFile, multerOptions, STORAGE_DIR, TEMP_DIR } from '../documents/file-storage';
import { MailService } from '../mail/mail.service';
import { TaskSecurityService, type TaskActor } from './security/task-security.service';
import { TasksService } from './tasks.service';
import { WorkflowService } from './workflow/workflow.service';
import { TasksController } from './tasks.controller';
import { WorkflowController } from './workflow/workflow.controller';

// Only run against a disposable database with the application schema and migration applied.
describe.skipIf(!process.env.TASK_TEST_DB_SOCKET)('multi-department tasks with PostgreSQL', () => {
  let db: DataSource;
  let tasks: TasksService;
  let workflow: WorkflowService;
  let security: TaskSecurityService;
  let app: INestApplication | undefined;
  let httpActor: TaskActor;
  const org = randomUUID();
  const otherOrg = randomUUID();
  const departments = [randomUUID(), randomUUID(), randomUUID()];
  const foreignDepartment = randomUUID();
  const issuerId = randomUUID();
  const managers = [randomUUID(), randomUUID()];
  const staff = [randomUUID(), randomUUID()];
  const lockedLeader = randomUUID();
  const foreignLeader = randomUUID();
  let role = randomUUID();
  let createdTaskId: string | undefined;
  const actor = (id: string, departmentId: string | null): TaskActor =>
    ({ id, organizationId: org, departmentId, roles: [] });
  const issuer = actor(issuerId, null);

  beforeAll(async () => {
    db = new DataSource({
      type: 'postgres',
      host: process.env.TASK_TEST_DB_SOCKET,
      port: Number(process.env.TASK_TEST_DB_PORT ?? 5432),
      username: process.env.TASK_TEST_DB_USER,
      database: process.env.TASK_TEST_DB_NAME ?? 'postgres',
    });
    await db.initialize();
    security = new TaskSecurityService(db);
    tasks = new TasksService(db, security, {} as MailService);
    workflow = new WorkflowService(db, security);
    await db.query(`INSERT INTO public.organizations(id,code,name) VALUES($1,$2,'Test'),($3,$4,'Other')`,
      [org, org, otherOrg, otherOrg]);
    for (const [index, id] of [...departments, foreignDepartment].entries()) {
      await db.query(`INSERT INTO public.departments(id,organization_id,code,name,department_type)
        VALUES($1,$2,$3,$3,'PHONG')`, [id, index === 3 ? otherOrg : org, id]);
    }
    for (const [id, dept] of [[issuerId, null], [managers[0], departments[0]], [managers[1], departments[1]], [staff[0], departments[0]], [staff[1], departments[1]]] as const) {
      await db.query(`INSERT INTO public.users(id,username,password_hash,full_name,organization_id,department_id)
        VALUES($1::uuid,$1::text,'test','Test User',$2,$3)`, [id, org, dept]);
    }
    await db.query(`INSERT INTO public.users(id,username,password_hash,full_name,organization_id,department_id,is_locked)
      VALUES($1::uuid,$1::text,'test','Locked',$2,$3,true),
            ($4::uuid,$4::text,'test','Foreign',$5,$6,false)`,
    [lockedLeader, org, departments[2], foreignLeader, otherOrg, foreignDepartment]);
    const roles = await db.query(`INSERT INTO public.roles(id,code,name) VALUES($1,'LANH_DAO_PHONG','Manager')
      ON CONFLICT(code) DO UPDATE SET code=excluded.code RETURNING id`, [role]);
    role = roles[0].id;
    await db.query(`INSERT INTO public.user_roles(user_id,role_id) VALUES($1,$3),($2,$3)`, [managers[0], managers[1], role]);
    await db.query(`INSERT INTO public.task_department_managers(department_id,user_id)
      VALUES($1,$2),($1,$3),($4,$5),($6,$7)`,
    [departments[1], managers[0], issuerId, departments[2], lockedLeader, departments[0], foreignLeader]);
  });

  afterAll(async () => {
    if (createdTaskId && db?.isInitialized) await tasks.delete(issuer, createdTaskId);
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  it('creates one task, notifies each leader once, and processes each route independently', async () => {
    const dto = { title: 'Shared task', organizationId: org, dueDate: '2027-01-01', departmentIds: departments, mainDepartmentId: departments[1] };
    const task = await tasks.create(issuer, dto);
    createdTaskId = task.id;
    expect(task.is_multi_department).toBe(true);
    expect(task.routes).toHaveLength(3);
    expect(task.routes.map((r: { department_role: string }) => r.department_role)).toEqual(['COORDINATE', 'MAIN', 'COORDINATE']);
    expect(task.departmentsWithoutLeaders).toEqual([departments[2]]);
    const notices = await db.query(`SELECT user_id FROM public.notifications WHERE task_id=$1 AND notification_type='TASK_ROUTED'`, [task.id]);
    expect(notices.map((row: { user_id: string }) => row.user_id).sort()).toEqual([...managers, issuerId].sort());

    const [routeA, routeB] = task.routes;
    await expect(workflow.accept(actor(managers[0], departments[0]), task.id)).rejects.toBeInstanceOf(BadRequestException);
    await expect(workflow.accept(actor(managers[1], departments[1]), task.id, routeA.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect((await tasks.list(actor(managers[1], departments[1]), {})).data.map((t: { id: string }) => t.id)).toContain(task.id);
    expect((await workflow.inbox(actor(managers[1], departments[1]))).map((r: { id: string }) => r.id)).toContain(routeB.id);

    await workflow.accept(actor(managers[0], departments[0]), task.id, routeA.id);
    await expect(workflow.delegate(actor(managers[0], departments[0]), task.id, { routeId: routeA.id, assigneeId: staff[1] })).rejects.toBeInstanceOf(BadRequestException);
    await workflow.delegate(actor(managers[0], departments[0]), task.id, { routeId: routeA.id, assigneeId: staff[0] });
    await tasks.addProgress(actor(staff[0], departments[0]), task.id, { routeId: routeA.id, progressPercent: 60 });
    await tasks.complete(issuer, task.id);
    await workflow.accept(actor(managers[1], departments[1]), task.id, routeB.id);
    await workflow.delegate(actor(managers[1], departments[1]), task.id, { routeId: routeB.id, assigneeId: staff[1] });

    const file = async (name: string): Promise<Express.Multer.File> => {
      const bytes = Buffer.from('%PDF-1.4 test');
      const path = join(TEMP_DIR, `${randomUUID()}.tmp`);
      await writeFile(path, bytes);
      return { fieldname: 'file', originalname: name, encoding: '7bit', mimetype: 'application/pdf',
        size: bytes.length, path, destination: TEMP_DIR, filename: '', buffer: Buffer.alloc(0), stream: Readable.from(bytes) };
    };
    await workflow.submit(actor(staff[0], departments[0]), task.id, { routeId: routeA.id, result: 'A' }, await file('a.pdf'));
    await workflow.submit(actor(staff[1], departments[1]), task.id, { routeId: routeB.id, result: 'B' }, await file('b.pdf'));
    await workflow.review(issuer, task.id, { routeId: routeA.id, decision: 'APPROVE' });
    await workflow.review(issuer, task.id, { routeId: routeB.id, decision: 'REJECT' });

    const routes = await workflow.routes(issuer, task.id);
    expect(routes.find((r: { id: string }) => r.id === routeA.id)).toMatchObject({ work_status: 'COMPLETED', result: 'A', responsible_user_id: staff[0] });
    expect(routes.find((r: { id: string }) => r.id === routeB.id)).toMatchObject({ work_status: 'IN_PROGRESS', result: 'B', responsible_user_id: staff[1], department_role: 'MAIN' });
    const detail = await tasks.get(issuer, task.id);
    expect(detail.status).toBe('COMPLETED');
    expect(detail.resultFiles).toHaveLength(2);
    expect(detail.resultFiles.map((f: { routeId: string }) => f.routeId)).toEqual(expect.arrayContaining([routeA.id, routeB.id]));
    const previousFile = (await db.query('SELECT storage_key FROM public.task_result_files WHERE task_id=$1 AND route_id=$2', [task.id, routeB.id]))[0];
    await workflow.submit(actor(staff[1], departments[1]), task.id, { routeId: routeB.id, result: 'B revised' }, await file('b-revised.pdf'));
    await deleteStoredFile(previousFile.storage_key);
    const updated = await tasks.get(issuer, task.id);
    expect(updated.resultFiles.map((f: { fileName: string }) => f.fileName).sort()).toEqual(['a.pdf', 'b-revised.pdf']);
    const report = await tasks.report(issuer, { departmentId: departments[0] });
    expect(report.data.map((r: { groupId: string }) => r.groupId)).toEqual([departments[0]]);
    await tasks.delete(issuer, task.id);
    createdTaskId = undefined;
  });

  it('rejects invalid or cross-organization departments without creating a task', async () => {
    const title = randomUUID();
    await expect(tasks.create(issuer, {
      title, organizationId: org, dueDate: '2027-01-01', departmentIds: [departments[0], foreignDepartment], mainDepartmentId: departments[0],
    })).rejects.toBeInstanceOf(BadRequestException);
    expect(await db.query('SELECT id FROM public.tasks WHERE title=$1', [title])).toEqual([]);
  });

  it('preserves the original single-department workflow', async () => {
    const task = await tasks.create(issuer, { title: 'Legacy', organizationId: org, dueDate: '2027-01-01' });
    createdTaskId = task.id;
    expect(task.is_multi_department).toBe(false);
    expect(task.status).toBe('NEW');
    const route = await workflow.route(issuer, task.id, { routeType: 'DEPARTMENT', departmentId: departments[0] });
    expect(route.department_role).toBe('MAIN');
    await workflow.accept(actor(managers[0], departments[0]), task.id);
    await workflow.delegate(actor(managers[0], departments[0]), task.id, { assigneeId: staff[0] });
    await workflow.submit(actor(staff[0], departments[0]), task.id, { result: 'Legacy result' });
    await workflow.review(issuer, task.id, { decision: 'APPROVE' });
    expect((await tasks.get(issuer, task.id)).status).toBe('COMPLETED');
    const report = await tasks.report(issuer, { departmentId: departments[0] });
    expect(report.data.map((r: { groupId: string }) => r.groupId)).toEqual([departments[0]]);
    await tasks.delete(issuer, task.id);
    createdTaskId = undefined;
  });

  it('accepts and validates the multi-department HTTP contract', async () => {
    httpActor = issuer;
    vi.spyOn(security, 'actor').mockImplementation(async () => httpActor);
    vi.spyOn(security, 'requirePermission').mockResolvedValue();
    const module = await Test.createTestingModule({
      controllers: [TasksController, WorkflowController],
      providers: [
        { provide: TasksService, useValue: tasks },
        { provide: WorkflowService, useValue: workflow },
        { provide: TaskSecurityService, useValue: security },
      ],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    const payload = { title: 'HTTP shared task', organizationId: org, dueDate: '2027-01-01', departmentIds: departments.slice(0, 2), mainDepartmentId: departments[1] };
    await request(app.getHttpServer()).post('/api/tasks').send({ ...payload, departmentIds: null }).expect(400);
    const { mainDepartmentId: _mainDepartmentId, ...withoutMain } = payload;
    await request(app.getHttpServer()).post('/api/tasks').send(withoutMain).expect(400);
    await request(app.getHttpServer()).post('/api/tasks').send({ ...payload, mainDepartmentId: departments[2] }).expect(400);
    await request(app.getHttpServer()).post('/api/tasks').send({ ...payload, mainDepartmentId: null }).expect(400);
    const created = await request(app.getHttpServer()).post('/api/tasks').send(payload).expect(201);
    createdTaskId = created.body.id;
    expect(created.body.routes).toHaveLength(2);
    expect(created.body.routes.map((r: { department_role: string }) => r.department_role)).toEqual(['COORDINATE', 'MAIN']);
    httpActor = actor(managers[0], departments[0]);
    await request(app.getHttpServer()).post(`/api/tasks/${created.body.id}/accept`).send({}).expect(400);
    await request(app.getHttpServer()).post(`/api/tasks/${created.body.id}/accept`).send({ routeId: created.body.routes[0].id, note: 'Đã tiếp nhận' }).expect(201);
    const history = await db.query(`SELECT new_value FROM public.task_history WHERE task_id=$1 AND action='ACCEPT'`, [created.body.id]);
    expect(history[0].new_value).toMatchObject({ routeId: created.body.routes[0].id, status: 'ACCEPTED', note: 'Đã tiếp nhận' });
    await tasks.delete(issuer, created.body.id);
    createdTaskId = undefined;
  });

  it('defaults the only selected department to MAIN', async () => {
    const task = await tasks.create(issuer, {
      title: 'One department', organizationId: org, dueDate: '2027-01-01', departmentIds: [departments[0]],
    });
    createdTaskId = task.id;
    expect(task.routes).toHaveLength(1);
    expect(task.routes[0].department_role).toBe('MAIN');
    await tasks.delete(issuer, task.id);
    createdTaskId = undefined;
  });

  it('creates a shared task with an uploaded source, protects download, and removes it on deletion', async () => {
    if (!app) throw new Error('HTTP application not initialized');
    httpActor = issuer;
    const pdf = Buffer.from('%PDF-1.4 source document');
    const created = await request(app.getHttpServer())
      .post('/api/tasks')
      .field('title', 'Uploaded source')
      .field('organizationId', org)
      .field('dueDate', '2027-01-01')
      .field('departmentIds', departments[0])
      .field('departmentIds', departments[1])
      .field('mainDepartmentId', departments[1])
      .field('priority', '2')
      .field('isImportant', 'false')
      .attach('file', pdf, 'nguon.pdf')
      .expect(201);
    createdTaskId = created.body.id;
    expect(created.body.priority).toBe('2');
    expect(created.body.is_important).toBe(false);
    expect(created.body.routes.map((r: { department_role: string }) => r.department_role)).toEqual(['COORDINATE', 'MAIN']);
    expect(created.body.sourceFile).toMatchObject({ fileName: 'nguon.pdf', mimeType: 'application/pdf', downloadUrl: `/api/tasks/${created.body.id}/source-file` });
    const file = (await db.query('SELECT storage_key FROM public.task_source_files WHERE task_id=$1', [created.body.id]))[0];
    const detail = await request(app.getHttpServer()).get(`/api/tasks/${created.body.id}`).expect(200);
    expect(detail.body.sourceFile).toMatchObject({ fileName: 'nguon.pdf' });
    expect(detail.body.sourceFile.storageKey).toBeUndefined();
    const downloaded = await request(app.getHttpServer()).get(`/api/tasks/${created.body.id}/source-file`).expect(200);
    expect(downloaded.body).toEqual(pdf);
    httpActor = actor(staff[0], departments[0]);
    await request(app.getHttpServer()).get(`/api/tasks/${created.body.id}/source-file`).expect(403);
    httpActor = issuer;
    await request(app.getHttpServer()).patch(`/api/tasks/${created.body.id}`).send({ documentId: randomUUID() }).expect(400);
    await tasks.delete(issuer, created.body.id);
    createdTaskId = undefined;
    await expect(access(join(STORAGE_DIR, file.storage_key))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('links an existing incoming document or rejects a conflicting upload', async () => {
    if (!app) throw new Error('HTTP application not initialized');
    httpActor = issuer;
    const documentId = randomUUID();
    await db.query(`INSERT INTO public.documents(id,title,received_by) VALUES($1,'Incoming document',$2)`, [documentId, issuerId]);
    const created = await request(app.getHttpServer()).post('/api/tasks').send({
      title: 'Linked source', organizationId: org, dueDate: '2027-01-01', documentId,
    }).expect(201);
    createdTaskId = created.body.id;
    expect(created.body.document_id).toBe(documentId);
    const detail = await request(app.getHttpServer()).get(`/api/tasks/${created.body.id}`).expect(200);
    expect(detail.body.sourceFile).toBeNull();
    await request(app.getHttpServer()).post('/api/tasks')
      .field('title', 'Conflicting source').field('organizationId', org).field('dueDate', '2027-01-01')
      .field('documentId', documentId).attach('file', Buffer.from('%PDF-1.4 source'), 'source.pdf').expect(400);
    await tasks.delete(issuer, created.body.id);
    createdTaskId = undefined;
    expect(await db.query('SELECT id FROM public.documents WHERE id=$1', [documentId])).toHaveLength(1);
    await db.query('DELETE FROM public.documents WHERE id=$1', [documentId]);
  });

  it('removes temporary uploads when request validation fails', async () => {
    if (!app) throw new Error('HTTP application not initialized');
    httpActor = issuer;
    let path: string | undefined;
    const storage = multerOptions.storage;
    const handleFile = storage._handleFile.bind(storage);
    const handle = vi.spyOn(storage, '_handleFile').mockImplementation((req, file, callback) =>
      handleFile(req, file, (error, info) => {
        path = info?.path;
        callback(error, info);
      }),
    );
    try {
      await request(app.getHttpServer()).post('/api/tasks')
        .field('organizationId', org)
        .field('dueDate', '2027-01-01')
        .field('isImportant', 'invalid')
        .attach('file', Buffer.from('%PDF-1.4 invalid request'), 'source.pdf')
        .expect(400);
      if (!path) throw new Error('Temporary file was not cleaned');
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      handle.mockRestore();
    }
  });

  it('rejects invalid source files and accepts a single multipart department', async () => {
    if (!app) throw new Error('HTTP application not initialized');
    httpActor = issuer;
    await request(app.getHttpServer()).post('/api/tasks')
      .field('title', 'Invalid file').field('organizationId', org).field('dueDate', '2027-01-01')
      .attach('file', Buffer.from('not a pdf'), 'invalid.pdf').expect(400);
    expect(await db.query('SELECT id FROM public.tasks WHERE title=$1', ['Invalid file'])).toEqual([]);
    const created = await request(app.getHttpServer()).post('/api/tasks')
      .field('title', 'One department upload').field('organizationId', org).field('dueDate', '2027-01-01')
      .field('departmentIds', departments[0]).attach('file', Buffer.from('%PDF-1.4 single'), 'single.pdf').expect(201);
    createdTaskId = created.body.id;
    expect(created.body.routes[0].department_role).toBe('MAIN');
    await tasks.delete(issuer, created.body.id);
    createdTaskId = undefined;
  });
});
