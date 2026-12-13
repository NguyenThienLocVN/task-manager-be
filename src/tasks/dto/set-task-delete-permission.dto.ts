import { IsBoolean } from 'class-validator';

export class SetTaskDeletePermissionDto {
  @IsBoolean() enabled!: boolean;
}
