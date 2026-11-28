import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
export class RouteTaskDto {
 @IsIn(['DEPARTMENT','DIRECT']) routeType!: 'DEPARTMENT'|'DIRECT';
 @IsUUID() departmentId!: string;
 @IsOptional() @IsUUID() assigneeId?: string;
 @IsOptional() @IsString() @MaxLength(2000) note?: string;
}
export class DelegateTaskDto {
 @IsOptional() @IsUUID() routeId?: string;
 @IsUUID() assigneeId!: string;
 @IsOptional() @IsString() @MaxLength(2000) note?: string;
}
export class ReviewTaskDto {
 @IsOptional() @IsUUID() routeId?: string;
 @IsIn(['APPROVE','REJECT']) decision!: 'APPROVE'|'REJECT';
 @IsOptional() @IsString() @MaxLength(4000) comment?: string;
}
export class SubmitTaskDto {
 @IsOptional() @IsUUID() routeId?: string;
 @IsOptional() @IsString() @MaxLength(10000) result?: string;
}
export class AcceptTaskDto {
 @IsOptional() @IsUUID() routeId?: string;
 @IsOptional() @IsString() @MaxLength(2000) note?: string;
}
