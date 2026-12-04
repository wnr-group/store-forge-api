import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ApiEndpoint } from '../../common/decorators/api-endpoint.decorator.js';
import {
  CurrentOrg,
  CurrentUser,
  OrgScoped,
  RequirePermission,
  TenantWide,
} from '../../common/decorators/decorators.js';
import type {
  AuthUser,
  OrgContext,
} from '../../common/interfaces/request-context.js';
import { StoreDomainsService } from './store-domains.service.js';
import {
  CreateStoreDomainDto,
  CreateStoreDto,
  ManagedStoreDto,
  SlugAvailabilityDto,
  SetStoreMembersDto,
  SlugAvailabilityQueryDto,
  StoreDomainDto,
  StoreMemberDto,
  StoreListQueryDto,
  StoreUsageDto,
  UpdateManagedStoreDto,
  UpdateStoreDomainDto,
  VerifyDomainResultDto,
} from './stores.dto.js';
import { StoresService } from './stores.service.js';

const StoreIdParam = () =>
  ApiParam({
    name: 'storeId',
    format: 'uuid',
    description: 'A store of your organization.',
  });
const DomainIdParam = () =>
  ApiParam({
    name: 'domainId',
    format: 'uuid',
    description: 'A domain of that store.',
  });

@ApiTags('stores')
@Controller('stores')
@OrgScoped()
@TenantWide()
export class StoresController {
  constructor(
    private readonly stores: StoresService,
    private readonly domains: StoreDomainsService,
  ) {}

  @Get()
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'List my stores',
    description:
      'The stores of your organization, newest first, with their domain counts. Archived stores are left out unless you ask for them with `?status=archived` or `?status=all`.',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: [ManagedStoreDto],
    paginated: true,
    message: 'Stores retrieved successfully',
  })
  list(@CurrentOrg() org: OrgContext, @Query() q: StoreListQueryDto) {
    return this.stores.list(org, q);
  }

  @Get('usage')
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'See how many stores my plan allows',
    description:
      'Your plan, the stores in use, the most the plan allows (`null` = unlimited) and whether another store can be created. Archived stores do not count.',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: StoreUsageDto,
    message: 'Store usage retrieved successfully',
    errors: [403],
  })
  usage(@CurrentOrg() org: OrgContext) {
    return this.stores.usage(org);
  }

  @Get('slug-availability')
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'Check whether a store address is free',
    description:
      'Store addresses are unique across StoreForge. Use this while the person types; creating or editing a store checks again.',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: SlugAvailabilityDto,
    message: 'Store address checked successfully',
    errors: [400],
  })
  slugAvailability(
    @CurrentOrg() org: OrgContext,
    @Query() q: SlugAvailabilityQueryDto,
  ) {
    return this.stores.slugAvailability(org, q.slug);
  }

  @Get('by-slug/:slug')
  @ApiParam({ name: 'slug', example: 'urban-nest' })
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'Find my store by its address',
    description:
      'Used when a dashboard is opened on a store own address: which of your stores has this address. Another organization store, or an archived one, is a 404.',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: ManagedStoreDto,
    message: 'Store retrieved successfully',
    errors: [404],
  })
  getBySlug(@CurrentOrg() org: OrgContext, @Param('slug') slug: string) {
    return this.stores.getBySlug(org, slug.toLowerCase());
  }

  @Post()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Create a store',
    description:
      'Adds a store to your organization if your plan has room for it (archived stores do not count). Only the organization Owner can do this. The organization always comes from your sign-in, never from the request.',
    auth: 'org',
    permission: 'store:manage, and you must be the Owner',
    body: CreateStoreDto,
    response: ManagedStoreDto,
    status: 201,
    message: 'Store created successfully',
    errors: [400, 403, 409],
  })
  create(@CurrentOrg() org: OrgContext, @Body() dto: CreateStoreDto) {
    return this.stores.create(org, dto);
  }

  @Get(':storeId')
  @StoreIdParam()
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'View a store',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: ManagedStoreDto,
    message: 'Store retrieved successfully',
    errors: [404],
  })
  get(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    return this.stores.get(org, storeId);
  }

  @Patch(':storeId')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Edit a store',
    description:
      'Same rules as `PATCH /store`, for the store in the address. Send only what you want to change. An archived store must be restored first.',
    auth: 'org',
    permission: 'store:manage',
    body: UpdateManagedStoreDto,
    response: ManagedStoreDto,
    message: 'Store updated successfully',
    errors: [400, 404, 409],
  })
  update(
    @CurrentOrg() org: OrgContext,
    @CurrentUser() user: AuthUser,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: UpdateManagedStoreDto,
  ) {
    return this.stores.update(org, user, storeId, dto);
  }

  @Delete(':storeId')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Archive a store',
    description:
      'Stores are never deleted. Archiving hides the store from its public address and frees a slot of your plan; nothing is lost and `POST /stores/{storeId}/restore` brings it back. You cannot archive your only store. Only the Owner can do this.',
    auth: 'org',
    permission: 'store:manage, and you must be the Owner',
    response: ManagedStoreDto,
    message: 'Store archived successfully',
    errors: [403, 404, 409],
  })
  archive(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    return this.stores.archive(org, storeId);
  }

  @Get(':storeId/members')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'See who may work in a store',
    description:
      'Every member of your organization, with whether they were given access to this store. The Owner always has access. Only the Owner can see and change this.',
    auth: 'org',
    permission: 'store:manage, and you must be the Owner',
    response: [StoreMemberDto],
    message: 'Store members retrieved successfully',
    errors: [403, 404],
  })
  listMembers(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    return this.stores.listMembers(org, storeId);
  }

  @Put(':storeId/members')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Choose who may work in a store',
    description:
      'Replaces the list of members who may work in this store. A member sees only the stores they are given: its products, orders, customers and settings. Only the Owner can do this.',
    auth: 'org',
    permission: 'store:manage, and you must be the Owner',
    body: SetStoreMembersDto,
    response: [StoreMemberDto],
    message: 'Store members updated successfully',
    errors: [400, 403, 404],
  })
  setMembers(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: SetStoreMembersDto,
  ) {
    return this.stores.setMembers(org, storeId, dto);
  }

  @Post(':storeId/restore')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Restore an archived store',
    description:
      'An archived store counts toward your plan again, so this is refused when the plan has no room. Only the Owner can do this.',
    auth: 'org',
    permission: 'store:manage, and you must be the Owner',
    response: ManagedStoreDto,
    message: 'Store restored successfully',
    errors: [403, 404, 409],
  })
  restore(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    return this.stores.restore(org, storeId);
  }

  // --- Domains -------------------------------------------------------------------------------------------------------

  @Get(':storeId/domains')
  @StoreIdParam()
  @RequirePermission('dashboard:view')
  @ApiEndpoint({
    summary: 'List the domains of a store',
    description:
      'Each domain shows its ownership state (`verificationStatus`) and, separately, its routing state (`routingStatus`), with the DNS records to set.',
    auth: 'org',
    permission: 'dashboard:view (any member)',
    response: [StoreDomainDto],
    message: 'Domains retrieved successfully',
    errors: [404],
  })
  listDomains(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
  ) {
    return this.domains.list(org, storeId);
  }

  @Post(':storeId/domains')
  @StoreIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Add a domain to a store',
    description:
      'Starts as unverified. Add the returned TXT record at your DNS provider, then call verify. Adding a domain does not switch DNS or the certificate on: see `hostingNote`.',
    auth: 'org',
    permission: 'store:manage',
    body: CreateStoreDomainDto,
    response: StoreDomainDto,
    status: 201,
    message: 'Domain added successfully',
    errors: [400, 404, 409],
  })
  addDomain(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Body() dto: CreateStoreDomainDto,
  ) {
    return this.domains.create(org, storeId, dto);
  }

  @Patch(':storeId/domains/:domainId')
  @StoreIdParam()
  @DomainIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Set or clear the primary domain',
    description:
      'Only a verified domain can become primary, and a store has at most one: the previous one is cleared.',
    auth: 'org',
    permission: 'store:manage',
    body: UpdateStoreDomainDto,
    response: StoreDomainDto,
    message: 'Domain updated successfully',
    errors: [400, 404, 409],
  })
  updateDomain(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('domainId', ParseUUIDPipe) domainId: string,
    @Body() dto: UpdateStoreDomainDto,
  ) {
    return this.domains.setPrimary(org, storeId, domainId, dto);
  }

  @Delete(':storeId/domains/:domainId')
  @StoreIdParam()
  @DomainIdParam()
  @RequirePermission('store:manage')
  @ApiEndpoint({
    summary: 'Remove a domain',
    description:
      'The store stays reachable at its generated address. Remember to remove the domain from the hosting project too.',
    auth: 'org',
    permission: 'store:manage',
    response: null,
    message: 'Domain removed successfully',
    errors: [404],
  })
  async removeDomain(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('domainId', ParseUUIDPipe) domainId: string,
  ) {
    await this.domains.remove(org, storeId, domainId);
    return null;
  }

  @Post(':storeId/domains/:domainId/verify')
  @StoreIdParam()
  @DomainIdParam()
  @RequirePermission('store:manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiEndpoint({
    summary: 'Check a domain',
    description:
      'Looks for the ownership TXT record while the domain is unverified. Once it is verified, also checks routing: whether DNS points at the host and HTTPS serves the store. The two results are reported separately.',
    auth: 'org',
    permission: 'store:manage',
    response: VerifyDomainResultDto,
    message: 'Domain checked successfully',
    errors: [404, 409, 429],
  })
  verifyDomain(
    @CurrentOrg() org: OrgContext,
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Param('domainId', ParseUUIDPipe) domainId: string,
  ) {
    return this.domains.verify(org, storeId, domainId);
  }
}
