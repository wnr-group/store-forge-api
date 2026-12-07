import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiParam, ApiTags } from '@nestjs/swagger';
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
  CategoryAncestorDto,
  CategoryAncestorsQueryDto,
  CategoryDependenciesDto,
  CategoryDescendantsQueryDto,
  CategoryDto,
  CategoryNodeDto,
  CategoryProductItemDto,
  CategoryProductsQueryDto,
  CategoryTreeNodeDto,
  CategoryTreeQueryDto,
  CreateCategoryDto,
  DeleteCategoryQueryDto,
  DeleteCategoryResultDto,
  ListCategoriesQueryDto,
  MoveCategoryDto,
  UpdateCategoryDto,
} from './categories.dto.js';
import { CategoriesService } from './categories.service.js';
import { CategoryProductsService } from './category-products.service.js';

@ApiTags('categories')
@Controller('categories')
@OrgScoped()
@RequireFeature('catalog_management')
export class CategoriesController {
  constructor(
    private readonly categories: CategoriesService,
    private readonly categoryProducts: CategoryProductsService,
  ) {}

  @Get()
  @RequirePermission('catalog:view')
  @ApiEndpoint({
    summary: 'List categories',
    description:
      'See the categories in your store, sorted by display order and then by name. Each one shows how many products are in it (`productCount`) and how many categories sit directly inside it (`childCount`). The list is returned at once, with no pages. Narrow it down with `search` (name or slug), `isActive` (`true` or `false`) and `parentId` (a category id, or `root` for the top-level ones). For example: `GET /categories?parentId=root&isActive=true`.',
    auth: 'org',
    permission: 'catalog:view',
    response: [CategoryDto],
    message: 'Categories retrieved successfully',
    errors: [400],
  })
  list(@CurrentOrg() org: OrgContext, @Query() query: ListCategoriesQueryDto) {
    return this.categories.list(org, query);
  }

  // Declared before `:id`, otherwise "tree" would be taken for a category id.
  @Get('tree')
  @RequirePermission('catalog:view')
  @ApiEndpoint({
    summary: 'See the category tree',
    description:
      'Get all your categories as a tree: every category lists the categories inside it in `children`, as deep as they go. Categories on the same level are sorted by display order and then by name. By default inactive categories are included. Send `isActive=true` to hide inactive categories together with everything inside them. Send `rootId` to get only one category and what is inside it (as a list with one item). `depth` starts at 1 for the top of the answer.',
    auth: 'org',
    permission: 'catalog:view',
    response: [CategoryTreeNodeDto],
    message: 'Category tree retrieved successfully',
    errors: [400, 404],
  })
  tree(@CurrentOrg() org: OrgContext, @Query() query: CategoryTreeQueryDto) {
    return this.categories.tree(org, query);
  }

  @Get(':id')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'View one category',
    description:
      'Get the details of a single category, including how many products and sub-categories are in it and the name of its parent category (if it has one).',
    auth: 'org',
    permission: 'catalog:view',
    response: CategoryDto,
    message: 'Category retrieved successfully',
    errors: [404],
  })
  get(@CurrentOrg() org: OrgContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.categories.get(org, id);
  }

  @Get(':id/descendants')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'List everything inside a category',
    description:
      'Get every category inside this one, at any depth, as a flat list that shows each category before the categories inside it. `depth` 1 means directly inside this category. The category itself is not in the list. Send `isActive=true` to hide inactive categories together with everything inside them.',
    auth: 'org',
    permission: 'catalog:view',
    response: [CategoryNodeDto],
    message: 'Category descendants retrieved successfully',
    errors: [400, 404],
  })
  descendants(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CategoryDescendantsQueryDto,
  ) {
    return this.categories.descendants(org, id, query);
  }

  @Get(':id/products')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'List the products of a category',
    description:
      'Get the products in a category, a page at a time. By default only the products put in this category itself; with `include_descendants=true` also the products of every category inside it, at any depth. A product is listed once, even if it is in several of those categories (`isDirect` says whether it is in this category itself). Search by name or product code (`search`), by product code or variant code (`sku`), filter by `status`, `stock_status` and the price range `min_price`/`max_price` (plain amounts in your store currency, both included), and sort with `sort_by` (`name`, `price`, `sku`, `stock`, `createdAt`) and `sort_order`. Searching, filtering, sorting and paging are all done by the server. Besides the usual page numbers, `meta` has `directCount` (the products in this category itself) and `totalCount` (the products in this category and everything inside it); neither depends on the filters or the page. For example: `GET /categories/{id}/products?include_descendants=true&stock_status=low&sort_by=price&sort_order=asc&page=1&limit=20`.',
    auth: 'org',
    permission: 'catalog:view',
    response: [CategoryProductItemDto],
    paginated: true,
    message: 'Category products retrieved successfully',
    errors: [404],
  })
  products(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CategoryProductsQueryDto,
  ) {
    return this.categoryProducts.list(org, id, query);
  }

  @Get(':id/dependencies')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'See what depends on a category',
    description:
      'Before deleting a category, see how many categories are directly inside it (`childCount`), how many products are in it (`productCount`), and how many of those products are in no other category (`uncategorisedIfRemoved`), so you know what choices the delete needs. Nothing is changed.',
    auth: 'org',
    permission: 'catalog:view',
    response: CategoryDependenciesDto,
    message: 'Category dependencies retrieved successfully',
    errors: [404],
  })
  dependencies(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.categories.dependencies(org, id);
  }

  @Get(':id/ancestors')
  @RequirePermission('catalog:view')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'See the path to a category',
    description:
      'Get the categories this one sits inside, starting with the top-level category and ending with its parent. Send `includeSelf=true` to add the category itself at the end, which gives the complete breadcrumb (for example Electronics, Mobiles, Android).',
    auth: 'org',
    permission: 'catalog:view',
    response: [CategoryAncestorDto],
    message: 'Category ancestors retrieved successfully',
    errors: [400, 404],
  })
  ancestors(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CategoryAncestorsQueryDto,
  ) {
    return this.categories.ancestors(org, id, query);
  }

  @Post()
  @RequirePermission('catalog:manage')
  @ApiEndpoint({
    summary: 'Add a category',
    description:
      'Add a new category to your store. If you do not give a slug (the short, web-address-friendly name), one is made from the category name; when that is already taken it gets a number (`android`, `android-2`). A slug you give yourself must be free. A category can be placed inside another one, but it can never end up inside itself. An image is optional: upload it first (see POST /uploads/signed-urls, scope `category`, with an `id` you choose) and send the returned `path` as `imagePath` together with the same `id`.',
    auth: 'org',
    permission: 'catalog:manage',
    body: CreateCategoryDto,
    response: CategoryDto,
    status: 201,
    message: 'Category created successfully',
    errors: [400, 409],
  })
  create(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateCategoryDto,
  ) {
    return this.categories.create(org, user, dto);
  }

  @Patch(':id')
  @RequirePermission('catalog:manage')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Edit a category',
    description:
      'Change a category. Send only the fields you want to change and the rest stay as they are. Send `parentId: null` to make it a top-level category. You cannot move a category inside itself or inside one of its own sub-categories, and such a request is refused. Send `imagePath: null` to remove the image; when the image is replaced or removed, the old file is deleted afterwards unless something else still uses it.',
    auth: 'org',
    permission: 'catalog:manage',
    body: UpdateCategoryDto,
    response: CategoryDto,
    message: 'Category updated successfully',
    errors: [400, 404, 409],
  })
  update(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryDto,
  ) {
    return this.categories.update(org, user, id, dto);
  }

  @Patch(':id/move')
  @RequirePermission('catalog:manage')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Move a category',
    description:
      'Put a category (together with everything inside it) under another category, or make it a top-level category with `parentId: null`. It goes last among its new siblings, unless you send `displayOrder`: it then takes that position and the categories at or after it move down by one. A category cannot be moved inside itself or inside one of its own subcategories; such a request is refused with `CATEGORY_CYCLE` and nothing changes. Moves are applied one at a time for your store, so two people moving categories at once cannot create a loop.',
    auth: 'org',
    permission: 'catalog:manage',
    body: MoveCategoryDto,
    response: CategoryDto,
    message: 'Category moved successfully',
    errors: [400, 404],
  })
  move(
    @CurrentOrg() org: OrgContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveCategoryDto,
  ) {
    return this.categories.move(org, id, dto);
  }

  @Delete(':id')
  @RequirePermission('catalog:delete')
  @ApiParam({ name: 'id', format: 'uuid' })
  @ApiEndpoint({
    summary: 'Remove a category',
    description:
      'Delete a category. An empty one is simply deleted. If it has sub-categories or products you must say where they go, otherwise nothing is deleted and the answer is a 409 error (`CATEGORY_HAS_DEPENDENCIES`) that says how many of each are unresolved (`details.children`, `details.products`). `childrenTo` is `root` (the top level) or the id of a category for the sub-categories; it cannot be the category itself or anything inside it. `productsTo` is `none` (the products are only taken out of this category and keep their others) or the id of a category they are moved to (it may be a category inside the deleted one). Only the category itself is ever deleted: sub-categories and products are kept. Everything happens in one step: if anything fails, nothing is changed. The category image is deleted too, unless something else still uses it. For example: `DELETE /categories/{id}?childrenTo=root&productsTo={otherCategoryId}`.',
    auth: 'org',
    permission: 'catalog:delete',
    response: DeleteCategoryResultDto,
    message: 'Category deleted successfully',
    errors: [400, 404, 409],
  })
  remove(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DeleteCategoryQueryDto,
  ) {
    return this.categories.remove(org, user, id, query);
  }
}
