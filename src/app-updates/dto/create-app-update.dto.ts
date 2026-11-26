import { IsDateString, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class CreateAppUpdateDto {
  @IsString()
  @Matches(/\S/)
  @MaxLength(50)
  version: string;

  @IsString()
  @Matches(/\S/)
  @MaxLength(255)
  title: string;

  @IsString()
  @Matches(/\S/)
  content: string;

  @IsOptional()
  @IsDateString({ strict: true })
  @Matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/)
  releasedAt?: string | null;
}
