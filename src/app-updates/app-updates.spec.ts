import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AppUpdate } from './app-update.entity';
import { AppUpdatesController } from './app-updates.controller';
import { AppUpdatesService } from './app-updates.service';

describe('App updates API', () => {
  const id = 'a51ef950-6a03-40aa-be1a-e4b0778ff555';
  let app: INestApplication;
  let row: AppUpdate | null;
  const repository = {
    find: vi.fn(),
    findOneBy: vi.fn(),
    create: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
  };

  beforeEach(async () => {
    row = null;
    vi.resetAllMocks();
    repository.find.mockImplementation(async () => row ? [row] : []);
    repository.findOneBy.mockImplementation(async ({ id: requestedId }) => row?.id === requestedId ? row : null);
    repository.create.mockImplementation((value) => ({ id, createdAt: new Date('2026-01-01T00:00:00Z'), ...value }));
    repository.save.mockImplementation(async (value) => { row = value; return row; });
    repository.delete.mockImplementation(async (requestedId) => {
      if (row?.id !== requestedId) return { affected: 0 };
      row = null;
      return { affected: 1 };
    });

    const module = await Test.createTestingModule({
      controllers: [AppUpdatesController],
      providers: [AppUpdatesService, { provide: getRepositoryToken(AppUpdate), useValue: repository }],
    }).overrideGuard(JwtAuthGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('creates, lists, reads, updates and deletes an update', async () => {
    const created = await request(app.getHttpServer()).post('/api/app-updates')
      .send({ version: '1.0', title: 'Release', content: 'New feature' }).expect(201);
    expect(created.body).toMatchObject({ id, version: '1.0', releasedAt: null });
    const list = await request(app.getHttpServer()).get('/api/app-updates').expect(200);
    expect(list.body).toHaveLength(1);
    expect(repository.find).toHaveBeenCalledWith({ order: { createdAt: 'DESC', id: 'DESC' } });
    await request(app.getHttpServer()).get(`/api/app-updates/${id}`).expect(200);
    await request(app.getHttpServer()).patch(`/api/app-updates/${id}`)
      .send({ releasedAt: '2026-11-25T22:00:00+07:00' }).expect(200)
      .expect((res) => expect(res.body.releasedAt).toBe('2026-11-25T15:00:00.000Z'));
    await request(app.getHttpServer()).patch(`/api/app-updates/${id}`)
      .send({ releasedAt: null }).expect(200)
      .expect((res) => expect(res.body).toMatchObject({ releasedAt: null, title: 'Release' }));
    await request(app.getHttpServer()).delete(`/api/app-updates/${id}`).expect(200);
  });

  it('rejects invalid data and reports missing records', async () => {
    await request(app.getHttpServer()).post('/api/app-updates')
      .send({ version: ' ', title: 'Release', content: 'Text' }).expect(400);
    await request(app.getHttpServer()).post('/api/app-updates')
      .send({ version: '1', title: 'Release', content: 'Text', releasedAt: '2026-11-25' }).expect(400);
    await request(app.getHttpServer()).patch(`/api/app-updates/${id}`).send({ title: null }).expect(400);
    await request(app.getHttpServer()).get('/api/app-updates/not-a-uuid').expect(400);
    await request(app.getHttpServer()).get(`/api/app-updates/${id}`).expect(404);
    await request(app.getHttpServer()).delete(`/api/app-updates/${id}`).expect(404);
  });

  it('reports version conflicts from the database', async () => {
    repository.save.mockRejectedValue(new QueryFailedError('INSERT', [], {
      name: 'error',
      message: 'duplicate key',
      code: '23505',
      constraint: 'app_updates_version_key',
    }));
    await request(app.getHttpServer()).post('/api/app-updates')
      .send({ version: '1', title: 'Release', content: 'Text' }).expect(409);
  });
});

describe('App updates authentication', () => {
  it('rejects requests without an access token', async () => {
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({})],
      controllers: [AppUpdatesController],
      providers: [JwtAuthGuard, { provide: AppUpdatesService, useValue: { findAll: vi.fn() } }],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    try {
      await request(app.getHttpServer()).get('/app-updates').expect(401);
      await request(app.getHttpServer()).post('/app-updates').send({}).expect(401);
    } finally {
      await app.close();
    }
  });
});
