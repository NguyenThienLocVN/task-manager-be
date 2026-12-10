import { Controller, Get, Query } from '@nestjs/common';
import { PublicTaskReportQueryDto } from './dto/tasks.dto';
import { TasksService } from './tasks.service';

@Controller('public/reports')
export class PublicTaskReportsController {
  constructor(private readonly service: TasksService) {}

  @Get('tasks/by-department')
  reportByDepartment(@Query() query: PublicTaskReportQueryDto) {
    return this.service.publicDepartmentReport(query);
  }
}
