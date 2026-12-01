import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  CatalogSlug,
  Check,
  OptionalText,
  RequiredText,
  WhenPresent,
} from '../../common/validation/fields.js';
import { DEFAULT_PAGE_SIZE } from '../../common/dto/pagination-query.dto.js';
import { PRODUCT_STATUSES } from '../../database/schema/enums.js';
import { ProductListItemDto } from '../products/products.dto.js';

export const DISPLAY_ORDER_MAX = 100000;

export class CategoryDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ example: 'summer-wear' }) slug!: string;
  @ApiPropertyOptional({ nullable: true }) description!: string | null;
  @ApiPropertyOptional({ format: 'uuid', nullable: true }) parentId!:
    string | null;
  @ApiPropertyOptional({ nullable: true }) parentName!: string | null;
  @ApiProperty({
    description: 'The number of products that are in this category.',
  })
  productCount!: number;
  @ApiPropertyOptional({
    nullable: true,
    description:
      'Where the category image is stored in the `products` storage bucket (`{tenantId}/categories/{id}/...`). This is a storage path, not a web address.',
  })
  imagePath!: string | null;
  @ApiProperty({
    description:
      'Position among the categories with the same parent, lowest first.',
  })
  displayOrder!: number;
  @ApiProperty({
    description:
      'Whether the category is switched on. Inactive categories are kept but meant to be hidden from shoppers.',
  })
  isActive!: boolean;
  @ApiProperty({
    description: 'The number of categories placed directly inside this one.',
  })
  childCount!: number;
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;
}

export class ListCategoriesQueryDto {
  @ApiPropertyOptional({
    maxLength: 80,
    description: 'Show only categories whose name or slug contains this text.',
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(80, { message: 'Search must be at most 80 characters.' })
  search?: string;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description:
      'Show only active (`true`) or only inactive (`false`) categories. Leave out to show both.',
  })
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'isActive must be true or false.' })
  isActive?: 'true' | 'false';

  @ApiPropertyOptional({
    description:
      'A category id to show only the categories directly inside it, or `root` for the top-level ones. Leave out to show every category.',
  })
  @IsOptional()
  @Check(
    (v) =>
      v === 'root' ||
      (typeof v === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          v,
        )),
    'parentId must be a category id or "root".',
  )
  parentId?: string;
}

export class CreateCategoryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'An id you create yourself, so you can upload the image into `{tenantId}/categories/{id}/` before the category exists. If you leave it out, the server makes one.',
  })
  @IsOptional()
  @IsUUID()
  id?: string;

  @ApiProperty({ maxLength: 80 })
  @RequiredText('Category name', 80)
  name!: string;

  @ApiPropertyOptional({
    description:
      'The short name used in web addresses, 2 to 80 characters long. If you leave it out, it is made from the category name and, when already taken, gets a number (`android-2`).',
  })
  @CatalogSlug()
  slug?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 1000 })
  @OptionalText('Description', 1000)
  description?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description:
      'The category this one sits inside. It must be in the same organization.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'Please select a valid parent category.' })
  parentId?: string | null;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: DISPLAY_ORDER_MAX,
    default: 0,
  })
  @IsOptional()
  @IsInt({ message: 'Display order must be a whole number.' })
  @Min(0, { message: 'Display order must be 0 or higher.' })
  @Max(DISPLAY_ORDER_MAX, {
    message: `Display order must be at most ${DISPLAY_ORDER_MAX}.`,
  })
  displayOrder?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean({ message: 'isActive must be true or false.' })
  isActive?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    maxLength: 300,
    description:
      'The `path` of an image uploaded with `POST /uploads/signed-urls` (scope `category`).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  imagePath?: string | null;
}

/** Partial update: omitted fields are unchanged. */
export class UpdateCategoryDto {
  @ApiPropertyOptional({ maxLength: 80 })
  @WhenPresent()
  @RequiredText('Category name', 80)
  name?: string;

  @ApiPropertyOptional()
  @CatalogSlug()
  slug?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 1000 })
  @OptionalText('Description', 1000)
  description?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @IsOptional()
  @IsUUID('all', { message: 'Please select a valid parent category.' })
  parentId?: string | null;

  @ApiPropertyOptional({ minimum: 0, maximum: DISPLAY_ORDER_MAX })
  @IsOptional()
  @IsInt({ message: 'Display order must be a whole number.' })
  @Min(0, { message: 'Display order must be 0 or higher.' })
  @Max(DISPLAY_ORDER_MAX, {
    message: `Display order must be at most ${DISPLAY_ORDER_MAX}.`,
  })
  displayOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean({ message: 'isActive must be true or false.' })
  isActive?: boolean;

  @ApiPropertyOptional({
    nullable: true,
    maxLength: 300,
    description:
      'The `path` of a newly uploaded image, or `null` to remove the image.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  imagePath?: string | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A category as it appears inside a tree, an ancestor list or a descendant list. */
export class CategoryNodeDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ example: 'android' }) slug!: string;
  @ApiPropertyOptional({ nullable: true }) description!: string | null;
  @ApiPropertyOptional({ format: 'uuid', nullable: true }) parentId!:
    string | null;
  @ApiPropertyOptional({ nullable: true }) imagePath!: string | null;
  @ApiProperty() displayOrder!: number;
  @ApiProperty() isActive!: boolean;
  @ApiProperty({
    description:
      'How deep this category is. 1 is the top of the result: a top-level category in the tree, or a direct child of the category in the descendants list.',
  })
  depth!: number;
  @ApiProperty({
    description: 'The number of products that are in this category.',
  })
  productCount!: number;
  @ApiProperty({
    description:
      'The number of categories directly inside this one that are part of this answer (hidden inactive branches are not counted).',
  })
  childCount!: number;
}

export class CategoryTreeNodeDto extends CategoryNodeDto {
  @ApiProperty({
    type: () => [CategoryTreeNodeDto],
    description:
      'The categories directly inside this one, by display order and then name.',
  })
  children!: CategoryTreeNodeDto[];
}

export class CategoryAncestorDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ example: 'mobiles' }) slug!: string;
  @ApiProperty({
    description: 'Position in the breadcrumb: 1 is the top-level category.',
  })
  depth!: number;
}

export class CategoryTreeQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Return only this category and everything below it (as a one-item list). Leave out for the whole tree.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'rootId must be a category id.' })
  rootId?: string;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description:
      '`true` hides inactive categories together with everything below them. Leave out (the default) to include inactive categories too. `false` is accepted and means the same as leaving it out.',
  })
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'isActive must be true or false.' })
  isActive?: 'true' | 'false';
}

export class CategoryDescendantsQueryDto {
  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description:
      '`true` hides inactive categories together with everything below them. Leave out (the default) to include them.',
  })
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'isActive must be true or false.' })
  isActive?: 'true' | 'false';
}

export class CategoryAncestorsQueryDto {
  @ApiPropertyOptional({
    enum: ['true', 'false'],
    default: 'false',
    description:
      '`true` adds the category itself as the last item, which makes the complete breadcrumb.',
  })
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'includeSelf must be true or false.' })
  includeSelf?: 'true' | 'false';
}

export class MoveCategoryDto {
  @ApiProperty({
    format: 'uuid',
    nullable: true,
    description:
      'The new parent category, or `null` to make this a top-level category. Required.',
  })
  @Check(
    (v) => v === null || (typeof v === 'string' && UUID_PATTERN.test(v)),
    'parentId must be a category id, or null for the top level.',
  )
  parentId!: string | null;

  @ApiPropertyOptional({
    minimum: 0,
    maximum: DISPLAY_ORDER_MAX,
    description:
      'Where to put it among its new siblings. Siblings at or after this position move down by one. Leave out to put it last.',
  })
  @IsOptional()
  @IsInt({ message: 'Display order must be a whole number.' })
  @Min(0, { message: 'Display order must be 0 or higher.' })
  @Max(DISPLAY_ORDER_MAX, {
    message: `Display order must be at most ${DISPLAY_ORDER_MAX}.`,
  })
  displayOrder?: number;
}

/** One row of the products of a category: the same fields as the product list, plus where the product comes from. */
export class CategoryProductItemDto extends ProductListItemDto {
  @ApiProperty({
    description:
      'True when the product is assigned to this category itself; false when it is here only because it is in a category inside this one (`include_descendants=true`).',
  })
  isDirect!: boolean;
}

const emptyToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

const PRICE_TEXT = /^\d{1,12}(\.\d{1,4})?$/;

/**
 * Query of `GET /categories/:id/products`. The names follow the category-management specification (snake_case),
 * on purpose: they are the contract of this endpoint.
 */
export class CategoryProductsQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1, maximum: 100000 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page: number = 1;

  @ApiPropertyOptional({ default: DEFAULT_PAGE_SIZE, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = DEFAULT_PAGE_SIZE;

  @ApiPropertyOptional({
    maxLength: 100,
    description: 'Words to look for in the product name or product code (SKU).',
  })
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    maxLength: 64,
    description:
      'Part of a product code (SKU). Also finds products by the SKU of one of their variants.',
  })
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(64)
  sku?: string;

  @ApiPropertyOptional({
    enum: ['true', 'false'],
    default: 'false',
    description:
      '`true` also lists the products of every category inside this one, at any depth. Each product is listed once, however many of these categories it is in.',
  })
  @IsOptional()
  @IsIn(['true', 'false'], {
    message: 'include_descendants must be true or false.',
  })
  include_descendants: 'true' | 'false' = 'false';

  @ApiPropertyOptional({ enum: ['all', ...PRODUCT_STATUSES], default: 'all' })
  @IsOptional()
  @IsIn(['all', ...PRODUCT_STATUSES])
  status: 'all' | (typeof PRODUCT_STATUSES)[number] = 'all';

  @ApiPropertyOptional({
    enum: ['all', 'in', 'low', 'out', 'untracked'],
    default: 'all',
    description:
      'The same meaning as `stock` in `GET /products`: `in` stock, `low` stock, `out` of stock, or `untracked` (stock is not counted).',
  })
  @IsOptional()
  @IsIn(['all', 'in', 'low', 'out', 'untracked'])
  stock_status: 'all' | 'in' | 'low' | 'out' | 'untracked' = 'all';

  @ApiPropertyOptional({
    example: '10.50',
    description:
      'The lowest price to list (included), as plain decimal text in your store currency. Compared with the product price shown in the list.',
  })
  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(PRICE_TEXT, {
    message: 'min_price must be a plain amount like 10 or 10.50.',
  })
  min_price?: string;

  @ApiPropertyOptional({
    example: '99.99',
    description:
      'The highest price to list (included), written like `min_price`.',
  })
  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(PRICE_TEXT, {
    message: 'max_price must be a plain amount like 10 or 10.50.',
  })
  max_price?: string;

  @ApiPropertyOptional({
    enum: ['name', 'price', 'sku', 'stock', 'createdAt'],
    default: 'createdAt',
  })
  @IsOptional()
  @IsIn(['name', 'price', 'sku', 'stock', 'createdAt'])
  sort_by: 'name' | 'price' | 'sku' | 'stock' | 'createdAt' = 'createdAt';

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_order: 'asc' | 'desc' = 'desc';
}

/** What still depends on a category, so the caller can decide where it goes before deleting. */
export class CategoryDependenciesDto {
  @ApiProperty({ description: 'The categories directly inside this one.' })
  childCount!: number;
  @ApiProperty({
    description:
      'The products in this category (assigned to it, or having it as their main category).',
  })
  productCount!: number;
  @ApiProperty({
    description:
      'How many of those products are in no other category, so they would be left without one if they are only taken out of this category.',
  })
  uncategorisedIfRemoved!: number;
}

/** Where the dependencies of a category go when it is deleted. */
export class DeleteCategoryQueryDto {
  @ApiPropertyOptional({
    description:
      'Where the categories inside the deleted category go: `root` (the top level) or the id of a category. Needed when it has subcategories. It cannot be the category itself or anything inside it.',
  })
  @IsOptional()
  @Check(
    (v) => v === 'root' || (typeof v === 'string' && UUID_PATTERN.test(v)),
    'childrenTo must be "root" or a category id.',
  )
  childrenTo?: string;

  @ApiPropertyOptional({
    description:
      'What happens to the products in the deleted category: `none` (they are only taken out of it and keep their other categories) or the id of a category they are moved to. Needed when it has products. It cannot be the category itself.',
  })
  @IsOptional()
  @Check(
    (v) => v === 'none' || (typeof v === 'string' && UUID_PATTERN.test(v)),
    'productsTo must be "none" or a category id.',
  )
  productsTo?: string;
}

export class DeleteCategoryResultDto {
  @ApiProperty({ description: 'Subcategories that were moved.' })
  movedChildren!: number;
  @ApiProperty({ description: 'Products that were moved to another category.' })
  movedProducts!: number;
  @ApiProperty({
    description: 'Products that were only taken out of the deleted category.',
  })
  detachedProducts!: number;
  @ApiProperty({
    description: 'Of those, the products that now have no category.',
  })
  uncategorisedProducts!: number;
}
