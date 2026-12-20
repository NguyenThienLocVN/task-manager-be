import { Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class CreateTaskAlertDto {
  @IsUUID() recipientId!: string;
  @IsIn(['RESPONSIBLE', 'DEPARTMENT_LEADER']) recipientType!: 'RESPONSIBLE' | 'DEPARTMENT_LEADER';
  @IsIn(['IN_APP', 'EMAIL']) method!: 'IN_APP' | 'EMAIL';
  @IsOptional() @IsUUID() routeId?: string;
  @IsString() @IsNotEmpty() @MaxLength(2000) message!: string;
}

export class QueryTaskAlertsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit = 20;
}
