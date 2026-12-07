import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { EntitlementsService } from '../entitlements/entitlements.service.js';
import { Body, Controller, Post } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { forbidden, invalid } from '../../common/app.exception.js';
import { can } from '../../common/constants/permissions.js';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  CurrentUser,
  OrgScoped,
  TenantWide,
} from '../../common/decorators/decorators.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import {
  categoryFolder,
  collectionFolder,
  IMAGE_TYPES,
  isDirectChild,
  MAX_IMAGES_PER_PRODUCT,
  productFolder,
  storeFolder,
  VARIANT_WIDTHS,
  VIDEO_TYPES,
} from './storage-paths.js';
import { StorageReferencesService } from './storage-references.service.js';
import { StorageService } from './storage.service.js';

class UploadVariantDto {
  @ApiProperty({
    enum: VARIANT_WIDTHS,
    description: 'The width class of this smaller copy of the image.',
  })
  @IsIn(VARIANT_WIDTHS, {
    message: 'A variant width must be 480, 960, 1600 or 2400.',
  })
  width!: number;

  @ApiProperty({
    description: 'File size in bytes, at most 5 MB.',
  })
  @IsInt()
  @Min(1)
  size!: number;
}

class UploadFileDto {
  @ApiProperty({ enum: [...IMAGE_TYPES, ...VIDEO_TYPES] })
  @IsIn([...IMAGE_TYPES, ...VIDEO_TYPES], {
    message:
      'Only JPEG, PNG and WebP images or MP4 and WebM videos are allowed.',
  })
  type!: (typeof IMAGE_TYPES)[number] | (typeof VIDEO_TYPES)[number];

  @ApiProperty({
    description:
      'File size in bytes. Images can be at most 5 MB; videos (store scope only) at most 50 MB.',
  })
  @IsInt()
  @Min(1)
  size!: number;

  @ApiPropertyOptional({
    enum: VARIANT_WIDTHS,
    description:
      'Images only, optional. The width class of this (largest) file when the image was resized in the browser and comes with smaller copies. The returned `path` then ends in `.r{width}.{extension}`. Leave it out to upload a single file as before.',
  })
  @IsOptional()
  @IsIn(VARIANT_WIDTHS, {
    message: 'The image width class must be 480, 960, 1600 or 2400.',
  })
  width?: number;

  @ApiPropertyOptional({
    type: [UploadVariantDto],
    description:
      'Required with `width`: one entry for EVERY smaller width class (for 1600: 480 and 960). They share the file type of the main file.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(VARIANT_WIDTHS.length - 1)
  @ValidateNested({ each: true })
  @Type(() => UploadVariantDto)
  variants?: UploadVariantDto[];
}

class RequestUploadsDto {
  @ApiProperty({ enum: ['product', 'collection', 'category', 'store'] })
  @IsIn(['product', 'collection', 'category', 'store'])
  scope!: 'product' | 'collection' | 'category' | 'store';

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The id of the product or collection these files belong to. Required unless the scope is `store`.',
  })
  @IsOptional()
  @IsUUID()
  ownerId?: string;

  @ApiProperty({
    type: [UploadFileDto],
    minItems: 1,
    maxItems: MAX_IMAGES_PER_PRODUCT,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_IMAGES_PER_PRODUCT)
  @ValidateNested({ each: true })
  @Type(() => UploadFileDto)
  files!: UploadFileDto[];
}

class UploadTargetDto {
  @ApiProperty({
    description:
      'The file location. Send this back when you save the product, collection or store.',
  })
  path!: string;
  @ApiProperty({ description: 'A token that can be used for one upload only.' })
  token!: string;
  @ApiProperty({
    description:
      'Upload the file to this address with a PUT request. It is a signed Supabase upload link.',
  })
  signedUrl!: string;
}

class VariantUploadTargetDto extends UploadTargetDto {
  @ApiProperty({ enum: VARIANT_WIDTHS })
  width!: number;
}

class FileUploadTargetDto extends UploadTargetDto {
  @ApiPropertyOptional({
    enum: VARIANT_WIDTHS,
    description:
      'Only when the request asked for variants: the width class of the main file.',
  })
  width?: number;

  @ApiPropertyOptional({
    type: [VariantUploadTargetDto],
    description:
      'Only when the request asked for variants: one upload link per smaller width class. Upload ALL of them before saving `path`: saving checks that every variant exists. Never save a variant path.',
  })
  variants?: VariantUploadTargetDto[];
}

class DiscardUploadsDto {
  @ApiProperty({ enum: ['product', 'collection', 'category', 'store'] })
  @IsIn(['product', 'collection', 'category', 'store'])
  scope!: Scope;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Same as for the upload links. Required unless the scope is `store`.',
  })
  @IsOptional()
  @IsUUID()
  ownerId?: string;

  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: 50,
    description:
      'Paths returned by `POST /uploads/signed-urls` that will not be saved (for example because one of the variants failed to upload). Sending a main path also discards its variants.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  paths!: string[];
}

class DiscardUploadsResultDto {
  @ApiProperty({
    type: [String],
    description:
      'The files that nothing references and that were therefore deleted (best effort: a failed deletion only leaves an unused file).',
  })
  discarded!: string[];
}

type Scope = 'product' | 'collection' | 'category' | 'store';

/** The caller's own folder for a scope: always built from the verified organization, never from the request. */
function folderFor(tenantId: string, scope: Scope, ownerId?: string): string {
  if (scope !== 'store' && !ownerId)
    throw invalid('ownerId is required.', {
      ownerId: 'Required for product, collection and category uploads',
    });
  return scope === 'store'
    ? storeFolder(tenantId)
    : scope === 'collection'
      ? collectionFolder(tenantId, ownerId!)
      : scope === 'category'
        ? categoryFolder(tenantId, ownerId!)
        : productFolder(tenantId, ownerId!);
}

@ApiTags('uploads')
@Controller('uploads')
@OrgScoped()
@TenantWide()
export class UploadsController {
  constructor(
    private readonly storage: StorageService,
    private readonly references: StorageReferencesService,
    private readonly entitlements: EntitlementsService,
  ) {}

  @Post('signed-urls')
  @ApiEndpoint({
    summary: 'Get links to upload images',
    description:
      "Ask for secure, one-time upload links for your images. Choose what the images are for (a product, a collection, a category or the store itself) and describe each file (its type and size). The folder the files go into is worked out from your own organization, never from the request, so nobody can upload into another store's folder. Then upload each file straight to Supabase Storage using its link, and send the `path` you got back when you save the product, collection or store.",
    auth: 'org',
    permission: '`store:manage` for scope `store`, otherwise `catalog:manage`',
    body: RequestUploadsDto,
    response: [FileUploadTargetDto],
    status: 201,
    message: 'Upload URLs created successfully',
  })
  async signedUrls(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestUploadsDto,
  ) {
    assertCanUpload(org, dto.scope);
    // The store's own logo is part of Settings and stays open on every plan; pictures for products, collections and categories belong to
    // the catalogue, which the plan must include.
    if (dto.scope !== 'store')
      await this.entitlements.assertFeatureAs(
        user.id,
        org.tenantId,
        'catalog_management',
      );
    const folder = folderFor(org.tenantId, dto.scope, dto.ownerId);
    // New uploads stop once the plan storage limit is reached (the file sizes being asked for count too, variants included).
    await this.entitlements.assertWithinLimitAs(
      user.id,
      org.tenantId,
      'storage_bytes',
      dto.files.reduce(
        (sum, file) =>
          sum +
          file.size +
          (file.variants ?? []).reduce((s, v) => s + v.size, 0),
        0,
      ),
    );
    return this.storage.createUploadTargets(
      user.token,
      folder,
      dto.files,
      dto.scope === 'store',
    );
  }

  @Post('discard')
  @ApiEndpoint({
    summary: 'Discard uploaded files that will not be saved',
    description:
      "Clean up after an upload that will not be used, for example when one of an image's smaller variants failed to upload or the form was abandoned. Send the paths you got from `POST /uploads/signed-urls` with the same scope (and `ownerId`). Only files in your own organization's folder for that scope are considered, and a file is deleted only when nothing references it: a saved image, and every variant a saved image needs, is never removed. Sending a main image path also discards its smaller variants. Paths that do not exist are ignored.",
    auth: 'org',
    permission: '`store:manage` for scope `store`, otherwise `catalog:manage`',
    body: DiscardUploadsDto,
    response: DiscardUploadsResultDto,
    message: 'Uploads discarded',
  })
  async discard(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Body() dto: DiscardUploadsDto,
  ) {
    assertCanUpload(org, dto.scope);
    const folder = folderFor(org.tenantId, dto.scope, dto.ownerId);
    for (const p of dto.paths)
      if (!isDirectChild(p, folder))
        throw invalid('A path is not an upload of this scope.', {
          paths: 'Must be a path returned for the same scope and owner',
        });
    return {
      discarded: await this.references.removeUnreferencedObjects(
        user,
        org.tenantId,
        dto.paths,
      ),
    };
  }
}

/** The role check of both routes: the store folder needs `store:manage`, every other scope `catalog:manage`. */
function assertCanUpload(org: OrgContext, scope: Scope): void {
  const needed = scope === 'store' ? 'store:manage' : 'catalog:manage';
  if (
    !can(
      {
        role: org.role,
        permissions: org.permissions,
        capabilities: org.capabilities,
      },
      needed,
    )
  )
    throw forbidden();
}
