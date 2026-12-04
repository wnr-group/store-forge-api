import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto.js';
import {
  CurrencyField,
  OptionalText,
  RequiredText,
  StoreSlug,
  TimezoneField,
  WhenPresent,
} from '../../common/validation/fields.js';
import { StoreDto, UpdateStoreDto } from '../store/store.dto.js';

export const STORE_LIST_FILTERS = ['active', 'archived', 'all'] as const;

/** A store as the store manager shows it: the settings plus its address, domains and archive state. */
export class ManagedStoreDto extends StoreDto {
  @ApiProperty({
    example: 'urban-nest-zqkod2',
    description:
      'The generated host label. The store is always reachable at `{subdomain}.{root domain}`, whatever custom domains it has.',
  })
  subdomain!: string;

  @ApiPropertyOptional({ nullable: true })
  archivedAt!: Date | null;

  @ApiProperty({
    description:
      'Send visitors of the generated address to the primary custom domain. It only takes effect once that domain is verified AND live.',
  })
  redirectToPrimaryDomain!: boolean;

  @ApiProperty({ description: 'Custom domains attached to this store.' })
  domainCount!: number;

  @ApiPropertyOptional({
    nullable: true,
    description: 'The primary custom domain, if one is set.',
  })
  primaryDomain!: string | null;
}

export class StoreListQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    enum: STORE_LIST_FILTERS,
    default: 'active',
    description:
      '`active` = every store that is not archived, `archived` = archived only, `all` = both.',
  })
  @IsOptional()
  @IsIn(STORE_LIST_FILTERS)
  status: (typeof STORE_LIST_FILTERS)[number] = 'active';

  @ApiPropertyOptional({ enum: ['createdAt', 'name'], default: 'createdAt' })
  @IsOptional()
  @IsIn(['createdAt', 'name'])
  sortBy: 'createdAt' | 'name' = 'createdAt';
}

export class CreateStoreDto {
  @ApiProperty({ minLength: 2, maxLength: 80 })
  @RequiredText('Store name', 80, 2)
  name!: string;

  @ApiPropertyOptional({
    description:
      'The store web address (3 to 40 lowercase letters, digits and hyphens). Left out, one is made from the name.',
  })
  @WhenPresent()
  @StoreSlug()
  slug?: string;

  @ApiPropertyOptional({ nullable: true, maxLength: 500 })
  @OptionalText('Store description', 500)
  description?: string | null;

  @ApiPropertyOptional({
    example: 'INR',
    description:
      'Defaults to the primary store currency. Once the organization has products or orders it must match that currency, because they are shared by all stores.',
  })
  @WhenPresent()
  @CurrencyField()
  currency?: string;

  @ApiPropertyOptional({
    example: 'Asia/Kolkata',
    description: 'Defaults to the primary store timezone.',
  })
  @WhenPresent()
  @TimezoneField()
  timezone?: string;
}

/** Everything `PATCH /store` accepts, plus the generated-address redirect switch. */
export class UpdateManagedStoreDto extends UpdateStoreDto {
  @ApiPropertyOptional({
    description:
      'Redirect the generated address to the primary custom domain once that domain is verified and live.',
  })
  @IsOptional()
  @IsBoolean()
  redirectToPrimaryDomain?: boolean;
}

export class StoreMemberDto {
  @ApiProperty({ format: 'uuid' }) userId!: string;
  @ApiPropertyOptional({ nullable: true }) fullName!: string | null;
  @ApiProperty() email!: string;
  @ApiProperty({ enum: ['owner', 'admin', 'staff'] }) role!: string;
  @ApiProperty({
    description:
      'Whether this person may work in the store. The Owner always can.',
  })
  hasAccess!: boolean;
}

export class SetStoreMembersDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    description:
      'Every member who may work in this store (replaces the list). Members of your organization only; the Owner always has access and is ignored.',
  })
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  userIds!: string[];
}

export class SlugAvailabilityQueryDto {
  @ApiProperty({ example: 'urban-nest' })
  @StoreSlug()
  slug!: string;
}

export class SlugAvailabilityDto {
  @ApiProperty() slug!: string;
  @ApiProperty() available!: boolean;
}

export class StoreUsageDto {
  @ApiProperty() planCode!: string;
  @ApiProperty() planName!: string;
  @ApiProperty({ example: 'active' }) subscriptionStatus!: string;
  @ApiProperty({
    description: 'Active (not archived) stores. These count toward the plan.',
  })
  used!: number;
  @ApiProperty({
    description: 'Archived stores. They do NOT count toward the plan.',
  })
  archived!: number;
  @ApiProperty({
    nullable: true,
    description: 'Most stores the plan allows. `null` = unlimited.',
  })
  max!: number | null;
  @ApiProperty({
    nullable: true,
    description: 'Where a warning starts (`null` = none).',
  })
  softLimit!: number | null;
  @ApiProperty({ nullable: true })
  remaining!: number | null;
  @ApiProperty({
    description:
      'Whether another store can be created or restored right now (the plan has room and the subscription is active).',
  })
  canCreate!: boolean;
  @ApiProperty() limitReached!: boolean;
}

// --- Domains -------------------------------------------------------------------------------------------------------

export class CreateStoreDomainDto {
  @ApiProperty({
    example: 'www.electronics.com',
    description:
      'The domain name only. A leading `https://`, a path or a trailing dot is removed; a port is refused.',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Enter a domain name.' })
  domain!: string;
}

export class UpdateStoreDomainDto {
  @ApiProperty({
    description:
      '`true` makes this the store primary domain (it must be verified; any other primary is unset). `false` leaves the store without a primary domain.',
  })
  @IsBoolean()
  isPrimary!: boolean;
}

export class DnsRecordDto {
  @ApiProperty({ example: 'TXT' }) type!: string;
  @ApiProperty({ example: '_storeforge-verify.www.electronics.com' })
  name!: string;
  @ApiProperty({ example: 'storeforge-verify=ab12...' }) value!: string;
}

export class DomainDnsInstructionsDto {
  @ApiProperty({
    type: DnsRecordDto,
    description:
      'Step 1 - proves you own the domain. Add it at your DNS provider.',
  })
  ownership!: DnsRecordDto;

  @ApiProperty({
    description:
      'Step 2 - points the domain at the host. Use the A record for a bare domain (`electronics.com`) and the CNAME for a subdomain (`www.electronics.com`).',
  })
  routing!: { a: DnsRecordDto; cname: DnsRecordDto };

  @ApiProperty({
    description:
      'Step 3 is not DNS: the domain must also be added to the hosting project (Vercel) so a certificate is issued. Ownership verification does not do that.',
  })
  hostingNote!: string;
}

export class StoreDomainDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) storeId!: string;
  @ApiProperty({ example: 'www.electronics.com' }) domain!: string;
  @ApiProperty() isPrimary!: boolean;
  @ApiProperty({
    enum: ['pending', 'verified', 'failed'],
    description: 'Ownership: has the TXT record been found?',
  })
  verificationStatus!: string;
  @ApiPropertyOptional({ nullable: true }) verifiedAt!: Date | null;
  @ApiProperty({
    enum: ['pending', 'dns_detected', 'active'],
    description:
      'Routing, separate from ownership: `dns_detected` = DNS points at the host, `active` = HTTPS on the domain serves the store. Only `active` domains are redirected to.',
  })
  routingStatus!: string;
  @ApiPropertyOptional({ nullable: true }) lastCheckedAt!: Date | null;
  @ApiProperty() createdAt!: Date;
  @ApiProperty({ type: DomainDnsInstructionsDto })
  dns!: DomainDnsInstructionsDto;
}

export class VerifyDomainResultDto {
  @ApiProperty({ type: StoreDomainDto }) domain!: StoreDomainDto;
  @ApiProperty({
    enum: ['verified', 'not_found', 'lookup_failed', 'already_verified'],
    description:
      'The ownership check: `not_found` = DNS answered without the record, `lookup_failed` = DNS could not be reached (try again).',
  })
  ownership!: string;
  @ApiProperty() message!: string;
}
