import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { CreateTaskAlertDto, QueryTaskAlertsDto } from './dto/task-alert.dto';
import { TaskSecurityService } from './security/task-security.service';
import { TaskAlertsService } from './task-alerts.service';

@Controller('tasks/:id/alerts')
@UseGuards(JwtAuthGuard)
export class TaskAlertsController {
  constructor(private readonly security: TaskSecurityService, private readonly alerts: TaskAlertsService) {}

  @Post()
  async send(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CreateTaskAlertDto) {
    return this.alerts.send(await this.security.actor(user), id, dto);
  }

  @Get()
  async list(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() query: QueryTaskAlertsDto) {
    return this.alerts.list(await this.security.actor(user), id, query);
  }
}
