import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
} from 'class-validator';

export const MAX_CATEGORIES_PER_REQUEST = 50;
export const MAX_PRODUCTS_PER_BULK = 100;

/** Repeated ids in a request mean the same thing as one: keep the first of each, in order. */
const unique = ({ value }: { value: unknown }) =>
  Array.isArray(value) ? [...new Set(value as unknown[])] : value;

export class AssignedCategoryPathItemDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
}

export class ProductCategoryDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() isActive!: boolean;
  @ApiProperty({
    description:
      'True for the product main category (`categoryId` of the product).',
  })
  isPrimary!: boolean;
  @ApiProperty({
    type: [AssignedCategoryPathItemDto],
    description:
      'The complete path, starting with the top-level category and ending with this category.',
  })
  path!: AssignedCategoryPathItemDto[];
  @ApiProperty({ example: 'Electronics › Mobiles › Android' })
  pathLabel!: string;
}

/** Replace the categories of a product (an empty list removes all of them). */
export class ReplaceProductCategoriesDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    maxItems: MAX_CATEGORIES_PER_REQUEST,
    description:
      'The categories the product should be in afterwards. Anything else is removed.',
  })
  @Transform(unique)
  @IsArray()
  @ArrayMaxSize(MAX_CATEGORIES_PER_REQUEST, {
    message: `At most ${MAX_CATEGORIES_PER_REQUEST} categories at a time.`,
  })
  @IsUUID('all', { each: true, message: 'Please select valid categories.' })
  categoryIds!: string[];

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description:
      'Which of the categories is the product main category. It must be in the final list. If you leave it out (or send null), the current main category is kept when it is still assigned; otherwise the first category of your list is used.',
  })
  @IsOptional()
  @IsUUID('all', { message: 'Please select a valid main category.' })
  primaryCategoryId?: string | null;
}

/** Add categories to a product, keeping the ones it already has. */
export class AddProductCategoriesDto extends ReplaceProductCategoriesDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: MAX_CATEGORIES_PER_REQUEST,
    description:
      'The categories to add. Ones the product already has are ignored.',
  })
  @Transform(unique)
  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one category.' })
  @ArrayMaxSize(MAX_CATEGORIES_PER_REQUEST, {
    message: `At most ${MAX_CATEGORIES_PER_REQUEST} categories at a time.`,
  })
  @IsUUID('all', { each: true, message: 'Please select valid categories.' })
  declare categoryIds: string[];
}

export const BULK_MODES = ['add', 'replace', 'remove'] as const;

export class BulkProductCategoriesDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: MAX_PRODUCTS_PER_BULK,
  })
  @Transform(unique)
  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one product.' })
  @ArrayMaxSize(MAX_PRODUCTS_PER_BULK, {
    message: `At most ${MAX_PRODUCTS_PER_BULK} products at a time.`,
  })
  @IsUUID('all', { each: true, message: 'Please select valid products.' })
  productIds!: string[];

  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: MAX_CATEGORIES_PER_REQUEST,
  })
  @Transform(unique)
  @IsArray()
  @ArrayMinSize(1, { message: 'Choose at least one category.' })
  @ArrayMaxSize(MAX_CATEGORIES_PER_REQUEST, {
    message: `At most ${MAX_CATEGORIES_PER_REQUEST} categories at a time.`,
  })
  @IsUUID('all', { each: true, message: 'Please select valid categories.' })
  categoryIds!: string[];

  @ApiPropertyOptional({
    enum: BULK_MODES,
    default: 'add',
    description:
      '`add` (the default) puts every product in these categories and keeps whatever else it is in. `replace` makes these categories the only ones of every product. `remove` takes every product out of these categories and keeps whatever else it is in.',
  })
  @IsOptional()
  @IsIn(BULK_MODES, { message: 'mode must be "add", "replace" or "remove".' })
  mode: (typeof BULK_MODES)[number] = 'add';
}

export class BulkProductCategoriesResultDto {
  @ApiProperty({ enum: BULK_MODES }) mode!: string;
  @ApiProperty() matchedProducts!: number;
  @ApiProperty({
    description: 'Products whose categories actually changed.',
  })
  updatedProducts!: number;
  @ApiProperty() assignmentsAdded!: number;
  @ApiProperty() assignmentsRemoved!: number;
}
