import { Entity, PrimaryColumn } from 'typeorm';

@Entity('document_field_departments')
export class DocumentFieldDepartmentEntity {
  @PrimaryColumn({ name: 'document_field_id', type: 'uuid' })
  documentFieldId: string;

  @PrimaryColumn({ name: 'department_id', type: 'uuid' })
  departmentId: string;
}
