import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { CertificatePublication } from '../certificate-publication';

export const DOCUMENT_KINDS = ['kelulusan', 'magang'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

// Install only via reviewed additive SQL, not TypeORM synchronize.
@Entity({ name: 'certificate_issuances', synchronize: false })
export class CertificateIssuance {
  @PrimaryColumn('uuid')
  batchId: string;

  @PrimaryColumn('uuid')
  programId: string;

  @PrimaryColumn('uuid')
  studentId: string;

  @PrimaryColumn('varchar', { length: 9 })
  kind: DocumentKind;

  @Column('varchar', { length: 128, nullable: true })
  draftNumber: string | null;

  @Column('varchar', { length: 128, nullable: true })
  officialNumber: string | null;

  @Column('integer')
  draftVersion: number;

  @Column('jsonb', { nullable: true })
  publication: CertificatePublication | null;
}
