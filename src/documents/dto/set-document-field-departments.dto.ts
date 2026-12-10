import { ArrayUnique, IsArray, IsUUID } from 'class-validator';

export class SetDocumentFieldDepartmentsDto {
  @IsArray() @ArrayUnique() @IsUUID(undefined, { each: true }) departmentIds: string[];
}
