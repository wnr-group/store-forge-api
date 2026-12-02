import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsObject, IsOptional, IsUUID, Min } from 'class-validator';
import type { SectionColorRule } from '../../database/schema/theme-presets.js';
import { ThemeSummaryDto } from './themes.dto.js';

export class ThemePresetSummaryDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ example: 'track-day' }) presetKey!: string;
  @ApiProperty({ example: 'Track Day' }) name!: string;
  @ApiProperty() description!: string;
  @ApiProperty({ example: 1 }) version!: number;
  @ApiProperty({ example: 1 }) sortOrder!: number;
  @ApiPropertyOptional({ nullable: true }) previewImageUrl!: string | null;
  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'The preset colours, for drawing a preview card without rendering the storefront.',
  })
  swatches!: Record<string, string>;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The design tokens, grouped like the theme settings: `colors`, `typography`, `buttons`, `layout`. Overlay them on the theme settings to preview the preset at desktop, tablet or mobile width. Nothing about your store changes.',
  })
  tokens!: Record<string, Record<string, unknown>>;

  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description:
      'Explicit colours for the footer, announcement bar and bands: `{doc, type, key, value}`. Overlay them on the theme documents to preview the preset.',
  })
  sectionColors!: SectionColorRule[];

  @ApiProperty({
    description: 'True when this is the preset last applied to your store.',
  })
  isSelected!: boolean;
}

export class ThemePresetDetailDto extends ThemePresetSummaryDto {}

export class ApplyPresetDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all', { message: 'Please choose a preset.' })
  presetId!: string;

  @ApiPropertyOptional({
    minimum: 1,
    description:
      'The theme settings revision you were looking at. When someone saved in the meantime nothing is written and you get a 409.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedRevision?: number;
}

export class SaveThemeConfigurationDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The whole theme settings document (`schemaVersion` and `settings`), as returned by the configuration endpoint.',
  })
  @IsObject({ message: 'The configuration must be an object.' })
  document!: Record<string, unknown>;

  @ApiProperty({
    minimum: 1,
    description: 'The revision you started editing from.',
  })
  @IsInt()
  @Min(1)
  expectedRevision!: number;
}

export class ThemeConfigurationVersionDto {
  @ApiProperty() revision!: number;
  @ApiProperty({ type: 'object', additionalProperties: true })
  document!: Record<string, unknown>;
  @ApiProperty() updatedAt!: Date;
}

export class PublishedThemeConfigurationDto {
  @ApiProperty() versionNumber!: number;
  @ApiProperty() publishedAt!: Date;
  @ApiProperty({ type: 'object', additionalProperties: true })
  document!: Record<string, unknown>;
}

export class SelectedPresetDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() presetKey!: string;
  @ApiProperty() name!: string;
  @ApiProperty() version!: number;
}

export class ThemeConfigurationDto {
  @ApiPropertyOptional({ type: ThemeSummaryDto, nullable: true })
  theme!: ThemeSummaryDto | null;
  @ApiPropertyOptional({ type: SelectedPresetDto, nullable: true })
  selectedPreset!: SelectedPresetDto | null;
  @ApiProperty({ type: ThemeConfigurationVersionDto })
  draft!: ThemeConfigurationVersionDto;
  @ApiPropertyOptional({
    type: PublishedThemeConfigurationDto,
    nullable: true,
    description: 'What shoppers see now. Null until you publish.',
  })
  published!: PublishedThemeConfigurationDto | null;
  @ApiProperty({
    description: 'True when the draft differs from what is published.',
  })
  hasUnpublishedChanges!: boolean;
}

export class ThemePreviewDto {
  @ApiProperty({ type: 'object', additionalProperties: true })
  theme!: Record<string, unknown>;
  @ApiProperty() revision!: number;
  @ApiProperty() storeSlug!: string;
}

export class PublicThemeDto {
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'The published theme settings; null when none are published.',
  })
  theme!: Record<string, unknown> | null;
}
