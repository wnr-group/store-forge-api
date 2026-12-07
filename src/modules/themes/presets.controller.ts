import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  OrgScoped,
  RequireFeature,
  RequirePermission,
} from '../../common/decorators/decorators.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import {
  ApplyPresetDto,
  SaveThemeConfigurationDto,
  ThemeConfigurationDto,
  ThemePresetDetailDto,
  ThemePresetSummaryDto,
  ThemePreviewDto,
} from './presets.dto.js';
import { PresetsService } from './presets.service.js';

@ApiTags('themes')
@Controller('themes/:themeId/presets')
@OrgScoped()
@RequireFeature('storefront_design')
export class ThemePresetsController {
  constructor(private readonly presets: PresetsService) {}

  @Get()
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'List the presets of a theme',
    description:
      'Get the ready-made looks (colours, fonts, button shapes) designed for one theme, with a colour swatch of each. `isSelected` marks the one your store applied last. Nothing about your store changes.',
    auth: 'org',
    permission: 'dashboard:view',
    response: [ThemePresetSummaryDto],
    message: 'Presets retrieved successfully',
    errors: [404],
  })
  list(
    @CurrentOrg() org: OrgContext,
    @Param('themeId', ParseUUIDPipe) themeId: string,
  ) {
    return this.presets.list(org, themeId);
  }

  @Get(':presetId')
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'View one preset',
    description:
      'Get a preset with its full design tokens, to preview it on your own pages at desktop, tablet or mobile width before you apply it. Nothing about your store changes.',
    auth: 'org',
    permission: 'dashboard:view',
    response: ThemePresetDetailDto,
    message: 'Preset retrieved successfully',
    errors: [404],
  })
  detail(
    @CurrentOrg() org: OrgContext,
    @Param('themeId', ParseUUIDPipe) themeId: string,
    @Param('presetId', ParseUUIDPipe) presetId: string,
  ) {
    return this.presets.detail(org, themeId, presetId);
  }
}

@ApiTags('themes')
@Controller('store/theme')
@OrgScoped()
@RequireFeature('storefront_design')
export class StoreThemeConfigurationController {
  constructor(private readonly presets: PresetsService) {}

  @Get('configuration')
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'See your theme configuration',
    description:
      'Get your draft theme settings (colours, fonts, buttons, layout) next to the published ones, the preset your draft started from, and whether there are changes not yet published.',
    auth: 'org',
    permission: 'dashboard:view',
    response: ThemeConfigurationDto,
    message: 'Theme configuration retrieved successfully',
    errors: [409],
  })
  configuration(@CurrentOrg() org: OrgContext) {
    return this.presets.configuration(org);
  }

  @Get('preview')
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'Preview your draft theme settings',
    description:
      'Get the draft theme settings so the storefront can draw them. Only members of the organization can read it, so a draft is never visible to shoppers.',
    auth: 'org',
    permission: 'dashboard:view',
    response: ThemePreviewDto,
    message: 'Theme preview retrieved successfully',
    errors: [409],
  })
  preview(@CurrentOrg() org: OrgContext) {
    return this.presets.preview(org);
  }

  @Post('apply-preset')
  @RequirePermission('design:edit')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiEndpoint({
    summary: 'Apply a preset to your draft',
    description:
      'Lay a preset over your draft theme settings. Only the colours, fonts, button shapes and layout the preset names change; your pages, content and published design stay as they are. Nothing goes live until you publish. Customise it afterwards in the editor.',
    auth: 'org',
    permission: 'store:manage',
    body: ApplyPresetDto,
    response: ThemeConfigurationDto,
    message: 'Preset applied as a draft',
    errors: [404, 409],
  })
  applyPreset(@CurrentOrg() org: OrgContext, @Body() dto: ApplyPresetDto) {
    return this.presets.applyPreset(org, dto);
  }

  @Put('configuration/draft')
  @RequirePermission('design:edit')
  @ApiEndpoint({
    summary: 'Save your theme customisations',
    description:
      'Save the theme settings you changed as a draft. The live storefront does not change until you publish. If someone else saved first you get a 409 with the current revision.',
    auth: 'org',
    permission: 'store:manage',
    body: SaveThemeConfigurationDto,
    response: ThemeConfigurationDto,
    message: 'Theme draft saved successfully',
    errors: [400, 409],
  })
  saveDraft(
    @CurrentOrg() org: OrgContext,
    @Body() dto: SaveThemeConfigurationDto,
  ) {
    return this.presets.saveDraft(org, dto);
  }
}
