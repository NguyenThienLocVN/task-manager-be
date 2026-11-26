import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { AppUpdate } from './app-update.entity';
import { CreateAppUpdateDto } from './dto/create-app-update.dto';
import { UpdateAppUpdateDto } from './dto/update-app-update.dto';

@Injectable()
export class AppUpdatesService {
  constructor(
    @InjectRepository(AppUpdate)
    private readonly repository: Repository<AppUpdate>,
  ) {}

  findAll() {
    return this.repository.find({ order: { createdAt: 'DESC', id: 'DESC' } });
  }

  async findOne(id: string) {
    const update = await this.repository.findOneBy({ id });
    if (!update) throw new NotFoundException('Không tìm thấy bản cập nhật');
    return update;
  }

  async create(dto: CreateAppUpdateDto) {
    const update = this.repository.create({
      version: dto.version,
      title: dto.title,
      content: dto.content,
      releasedAt: dto.releasedAt == null ? null : new Date(dto.releasedAt),
    });
    return this.save(update);
  }

  async update(id: string, dto: UpdateAppUpdateDto) {
    const update = await this.findOne(id);
    if (dto.version !== undefined) update.version = dto.version;
    if (dto.title !== undefined) update.title = dto.title;
    if (dto.content !== undefined) update.content = dto.content;
    if (dto.releasedAt !== undefined) {
      update.releasedAt = dto.releasedAt === null ? null : new Date(dto.releasedAt);
    }
    return this.save(update);
  }

  async remove(id: string) {
    const result = await this.repository.delete(id);
    if (!result.affected) throw new NotFoundException('Không tìm thấy bản cập nhật');
    return { message: 'Xóa bản cập nhật thành công' };
  }

  private async save(update: AppUpdate) {
    try {
      return await this.repository.save(update);
    } catch (error) {
      if (error instanceof QueryFailedError &&
          error.driverError?.code === '23505' &&
          error.driverError?.constraint === 'app_updates_version_key') {
        throw new ConflictException('Phiên bản đã tồn tại');
      }
      throw error;
    }
  }
}
