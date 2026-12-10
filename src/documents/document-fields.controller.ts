import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { TaskSecurityService } from '../tasks/security/task-security.service';
import { DocumentsService } from './documents.service';
import { SetDocumentFieldDepartmentsDto } from './dto/set-document-field-departments.dto';

@Controller('document-fields')
@UseGuards(JwtAuthGuard)
export class DocumentFieldsController {
  constructor(
    private readonly service: DocumentsService,
    private readonly security: TaskSecurityService,
  ) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const actor = await this.security.actor(user);
    return this.service.listFields(actor);
  }

  @Put(':id/departments')
  async setDepartments(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetDocumentFieldDepartmentsDto,
  ) {
    const actor = await this.security.actor(user);
    if (!(await this.security.hasAnyRole(actor, ['QUAN_TRI_VIEN', 'LANH_DAO_CO_QUAN']))) {
      throw new ForbiddenException('Chỉ Lãnh đạo cơ quan hoặc Quản trị viên được quản lý lĩnh vực');
    }
    return this.service.setFieldDepartments(id, dto.departmentIds, actor);
  }
}
