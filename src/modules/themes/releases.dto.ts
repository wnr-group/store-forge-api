import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsObject, IsOptional } from 'class-validator';

export class ReleasePublisherDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiPropertyOptional({ nullable: true }) name!: string | null;
  @ApiPropertyOptional({ nullable: true }) email!: string | null;
}

export class ReleaseRestoredFromDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() releaseNumber!: number;
}

export class ReleaseSummaryDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    description:
      'The version of the whole theme: 1, 2, 3 ... counted per store. Every publish adds one.',
  })
  releaseNumber!: number;
  @ApiProperty({
    enum: ['publish', 'restore', 'migration'],
    description:
      '`restore`: published after loading an older version as a draft. `migration`: history that existed before versions were numbered.',
  })
  source!: string;
  @ApiPropertyOptional({ nullable: true }) label!: string | null;
  @ApiProperty() publishedAt!: Date;
  @ApiPropertyOptional({
    type: ReleasePublisherDto,
    nullable: true,
    description:
      'Who published. Null when the publisher is unknown or no longer a member.',
  })
  publishedBy!: ReleasePublisherDto | null;
  @ApiPropertyOptional({ type: ReleaseRestoredFromDto, nullable: true })
  restoredFrom!: ReleaseRestoredFromDto | null;
  @ApiProperty({ description: 'True for the version shoppers see now.' })
  isLive!: boolean;
  @ApiProperty({ description: 'How many pages and shared parts it holds.' })
  pageCount!: number;
  @ApiProperty({
    description:
      'How many of them differ from the previous version (all of them for the first).',
  })
  changedPages!: number;
}

export class ReleasePageDto {
  @ApiProperty({ format: 'uuid' }) templateId!: string;
  @ApiProperty() kind!: string;
  @ApiProperty() name!: string;
  @ApiProperty() isDefault!: boolean;
  @ApiProperty({ description: 'The version of this page inside the release.' })
  versionNumber!: number;
}

export class ReleaseDetailDto extends ReleaseSummaryDto {
  @ApiProperty({ type: [ReleasePageDto] }) pages!: ReleasePageDto[];
}

export class ReleasePreviewPageDto extends ReleasePageDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'The page document exactly as it was published.',
  })
  document!: Record<string, unknown>;
}

export class ReleasePreviewDto {
  @ApiProperty({ type: ReleaseSummaryDto }) release!: ReleaseSummaryDto;
  @ApiProperty({ type: [ReleasePreviewPageDto] })
  pages!: ReleasePreviewPageDto[];
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'Theme settings (colours, fonts, logo ...) of that version.',
  })
  theme!: Record<string, unknown> | null;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'Header, footer and announcement of that version.',
  })
  groups!: Record<string, unknown>;
  @ApiProperty({ example: 'acme-store' }) storeSlug!: string;
}

export class PendingRestoreDto {
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty() releaseNumber!: number;
  @ApiProperty() restoredAt!: Date;
}

export class RestoreReleaseDto {
  @ApiPropertyOptional({
    description:
      'Set to true to replace drafts that have unpublished changes. Without it, a restore that would replace any is refused (409) and nothing changes. The replaced drafts are kept as backups.',
  })
  @IsOptional()
  @IsBoolean()
  confirmReplaceDrafts?: boolean;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'number' },
    description:
      'The draft revision the editor started from, by page id. A page that changed since is refused (409).',
  })
  @IsOptional()
  @IsObject()
  expectedRevisions?: Record<string, number>;
}

export class RestoredPageDto {
  @ApiProperty({ format: 'uuid' }) templateId!: string;
  @ApiProperty() kind!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    enum: ['loaded', 'unchanged', 'skipped'],
    description:
      '`loaded`: the draft now holds that version. `unchanged`: the draft already matched. `skipped`: the page no longer exists.',
  })
  action!: string;
}

export class RestoreWarningDto {
  @ApiProperty({ example: 'missing_image' }) type!: string;
  @ApiProperty({ description: 'The page it is on.' }) kind!: string;
  @ApiProperty() path!: string;
}

export class RestoreReleaseResultDto {
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty() releaseNumber!: number;
  @ApiProperty({ type: [RestoredPageDto] }) pages!: RestoredPageDto[];
  @ApiProperty({
    description: 'Drafts with unpublished changes that were saved as backups.',
  })
  draftsBackedUp!: number;
  @ApiProperty({ type: [RestoreWarningDto] }) warnings!: RestoreWarningDto[];
}
