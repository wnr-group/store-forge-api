import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiParam, ApiTags } from '@nestjs/swagger';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  OrgScoped,
  RequireFeature,
  RequirePermission,
} from '../../common/decorators/decorators.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import {
  AddProductCategoriesDto,
  BulkProductCategoriesDto,
  BulkProductCategoriesResultDto,
  ProductCategoryDto,
  ReplaceProductCategoriesDto,
} from './product-categories.dto.js';
import { ProductCategoriesService } from './product-categories.service.js';

@ApiTags('products')
@Controller('products')
@OrgScoped()
@RequireFeature('catalog_management')
export class ProductCategoriesController {
  constructor(private readonly assignments: ProductCategoriesService) {}

  @Post('bulk-categories')
  @RequirePermission('catalog:manage')
  @ApiEndpoint({
    summary: 'Put several products in categories',
    description:
      'Give many products (up to 100) the same categories (up to 50) in one go. With `mode: "add"` (the default) every product is put in these categories and keeps whatever else it is in. With `mode: "replace"` these categories become the only ones of every product. With `mode: "remove"` every product is taken out of these categories and keeps its others (a product that was not in them is left alone, and if one of them was the main category of a product, the oldest remaining category becomes the main one). It is all or nothing: if any product or category does not belong to your store, nothing is changed. A product that has no main category gets the first category of your list as its main one.',
    auth: 'org',
    permission: 'catalog:manage',
    body: BulkProductCategoriesDto,
    response: BulkProductCategoriesResultDto,
    message: 'Product categories updated successfully',
    errors: [400],
  })
  bulk(@CurrentOrg() org: OrgContext, @Body() dto: BulkProductCategoriesDto) {
    return this.assignments.bulk(org, dto);
  }

  @Get(':id/categories')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'See the categories of a product',
    description:
      'Get every category the product is in, each with its complete path (for example Electronics › Mobiles › Android). The main category (`isPrimary`) comes first.',
    auth: 'org',
    permission: 'catalog:view',
    response: [ProductCategoryDto],
    message: 'Product categories retrieved successfully',
    errors: [404],
  })
  list(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.assignments.list(org, id);
  }

  @Put(':id/categories')
  @RequirePermission('catalog:manage')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Set the categories of a product',
    description:
      'Replace the categories of a product with exactly the list you send; categories not in the list are removed. An empty list removes all of them. Send `primaryCategoryId` to choose the main category (it must be in the list); otherwise the current main category is kept while it is still in the list, and the first category of the list is used if it is not. Everything is saved together or not at all. Answers with the new list.',
    auth: 'org',
    permission: 'catalog:manage',
    body: ReplaceProductCategoriesDto,
    response: [ProductCategoryDto],
    message: 'Product categories updated successfully',
    errors: [400, 404],
  })
  replace(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceProductCategoriesDto,
  ) {
    return this.assignments.replace(org, id, dto);
  }

  @Post(':id/categories')
  @RequirePermission('catalog:manage')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Add categories to a product',
    description:
      'Put the product in more categories and keep the ones it already has. Categories it is already in are ignored, so repeating the request is safe. Send `primaryCategoryId` to make one of them the main category. Answers with the new list.',
    auth: 'org',
    permission: 'catalog:manage',
    body: AddProductCategoriesDto,
    response: [ProductCategoryDto],
    status: 201,
    message: 'Product categories updated successfully',
    errors: [400, 404],
  })
  add(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddProductCategoriesDto,
  ) {
    return this.assignments.add(org, id, dto);
  }

  @Delete(':id/categories/:categoryId')
  @RequirePermission('catalog:manage')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiParam({ name: 'categoryId', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Take a product out of a category',
    description:
      'Remove one category from a product. If it was the main category, the oldest remaining category becomes the main one, or the product has none if nothing is left. If the product was not in that category nothing changes and the answer is still a success, so repeating the request is safe. The category itself and its products are not touched. Answers with the new list.',
    auth: 'org',
    permission: 'catalog:manage',
    response: [ProductCategoryDto],
    message: 'Product categories updated successfully',
    errors: [404],
  })
  remove(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
  ) {
    return this.assignments.remove(org, id, categoryId);
  }
}
