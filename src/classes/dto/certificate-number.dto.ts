import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  DOCUMENT_KINDS,
  type DocumentKind,
} from '../entities/certificate-issuance.entity';

export class CertificateDraftDto {
  @IsIn(DOCUMENT_KINDS)
  kind: DocumentKind;

  // Null explicitly clears the draft; omission is invalid.
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  number: string | null;

  @IsInt()
  @Min(0)
  @Max(2147483646)
  expectedVersion: number;
}

export class CertificateNimDto {
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  nim: string | null;
}

export class CertificateExclusionDto {
  @IsBoolean()
  excluded: boolean;
}

export class CertificateImportRowDto {
  @IsUUID()
  studentId: string;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  nim?: string | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  kelulusan?: string | null;

  @IsOptional()
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  magang?: string | null;

  @IsOptional()
  @IsBoolean()
  excluded?: boolean;
}

export class CertificateImportDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => CertificateImportRowDto)
  rows: CertificateImportRowDto[];
}

export class CertificateSyncDto {
  @IsString()
  @Matches(/^[0-9a-f]{64}$/)
  revision: string;

  @IsBoolean()
  confirmReplacement: boolean;
}
