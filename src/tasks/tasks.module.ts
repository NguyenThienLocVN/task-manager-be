import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';
import { WorkflowService } from './workflow/workflow.service';
import { WorkflowController } from './workflow/workflow.controller';
import { TaskSecurityService } from './security/task-security.service';
import { MailModule } from '../mail/mail.module';
import { TaskDeletePermissionsController } from './task-delete-permissions.controller';
import { TaskDeletePermissionsService } from './task-delete-permissions.service';
import { TaskAlertsController } from './task-alerts.controller';
import { TaskAlertsService } from './task-alerts.service';
@Module({
  imports: [JwtModule.register({}), MailModule],
  controllers: [TasksController, WorkflowController, TaskDeletePermissionsController, TaskAlertsController],
  providers: [JwtAuthGuard, TaskSecurityService, TasksService, WorkflowService, TaskDeletePermissionsService, TaskAlertsService],
  exports: [JwtAuthGuard, TaskSecurityService],
})
export class TasksModule {}
