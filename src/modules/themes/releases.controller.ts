import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  CurrentUser,
  OrgScoped,
  RequireFeature,
  RequirePermission,
} from '../../common/decorators/decorators.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import {
  PendingRestoreDto,
  ReleaseDetailDto,
  ReleasePreviewDto,
  ReleaseSummaryDto,
  RestoreReleaseDto,
  RestoreReleaseResultDto,
} from './releases.dto.js';
import { ReleasesService } from './releases.service.js';

/**
 * Theme version history: every publish of the theme is kept as a numbered, immutable version of the whole theme. Old versions
 * can be previewed and restored into the draft; restoring never goes live and never changes history.
 */
@ApiTags('store-design')
@Controller('store/theme/releases')
@OrgScoped()
@RequireFeature('storefront_design')
export class ReleasesController {
  constructor(private readonly releases: ReleasesService) {}

  @Get()
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'List the versions of your theme',
    description:
      'Every time the theme is published a numbered version of the whole theme is kept: its pages, header, footer, announcement and theme settings. This lists them newest first, with who published, when, how many pages changed and which one is live.',
    auth: 'org',
    permission: 'dashboard:view',
    response: [ReleaseSummaryDto],
    message: 'Versions retrieved successfully',
  })
  list(@CurrentOrg() org: OrgContext) {
    return this.releases.list(org);
  }

  @Get('pending')
  @RequirePermission('design:view')
  @ApiEndpoint({
    summary: 'See whether the draft came from a restored version',
    description:
      'After an old version is restored into the draft, this says which one, until the theme is published or another theme is applied. Null when the draft is not a restored version.',
    auth: 'org',
    permission: 'dashboard:view',
    response: PendingRestoreDto,
    message: 'Pending restore retrieved successfully',
  })
  pending(@CurrentOrg() org: OrgContext) {
    return this.releases.pendingRestore(org);
  }

  @Get(':id')
  @RequirePermission('design:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'See one version of your theme',
    description:
      'One version of the theme with the pages it holds and the version of each page.',
    auth: 'org',
    permission: 'dashboard:view',
    response: ReleaseDetailDto,
    message: 'Version retrieved successfully',
    errors: [404],
  })
  get(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.releases.get(org, id);
  }

  @Get(':id/preview')
  @RequirePermission('design:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Preview an old version of your theme',
    description:
      'Get the pages, theme settings and shared parts exactly as they were in that version, so the editor can draw them. Read-only: the live store and your drafts are not touched.',
    auth: 'org',
    permission: 'dashboard:view',
    response: ReleasePreviewDto,
    message: 'Preview retrieved successfully',
    errors: [404],
  })
  preview(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.releases.preview(org, id);
  }

  @Post(':id/restore')
  @RequirePermission('design:edit')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Load an old version into your draft',
    description:
      'Puts every page of that version into your draft, in one step: either all of it is loaded or none. The live store does not change and no version is removed; publish the theme to make the restored version live as a new version. Drafts with unpublished changes are only replaced when you set `confirmReplaceDrafts`, and are saved as backups first.',
    auth: 'org',
    permission: 'store:manage',
    body: RestoreReleaseDto,
    response: RestoreReleaseResultDto,
    message: 'Version loaded into your draft',
    errors: [400, 404, 409],
  })
  restore(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RestoreReleaseDto,
  ) {
    return this.releases.restore(org, id, dto, user.token);
  }
}
