import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { TaskSecurityService } from './security/task-security.service';
import { SetTaskDeletePermissionDto } from './dto/set-task-delete-permission.dto';
import { TaskDeletePermissionsService } from './task-delete-permissions.service';

@Controller('task-delete-permissions')
@UseGuards(JwtAuthGuard)
export class TaskDeletePermissionsController {
  constructor(
    private readonly service: TaskDeletePermissionsService,
    private readonly security: TaskSecurityService,
  ) {}

  private async authorizeManager(user: AuthUser) {
    const actor = await this.security.actor(user);
    if (!(await this.security.hasAnyRole(actor, ['ADMIN']))) {
      throw new ForbiddenException('Chỉ ADMIN được quản lý quyền xoá công việc');
    }
    return actor;
  }

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    return this.service.list(await this.authorizeManager(user));
  }

  @Put(':userId')
  async set(
    @CurrentUser() user: AuthUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: SetTaskDeletePermissionDto,
  ) {
    return this.service.set(await this.authorizeManager(user), userId, dto.enabled);
  }
}
