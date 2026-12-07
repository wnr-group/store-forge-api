import { Module } from '@nestjs/common';
import { StoreModule } from '../store/store.module.js';
import { DomainVerificationService } from './domain-verification.service.js';
import { StoreDomainsService } from './store-domains.service.js';
import { StoresController } from './stores.controller.js';
import { StoresService } from './stores.service.js';

@Module({
  imports: [StoreModule],
  controllers: [StoresController],
  providers: [StoresService, StoreDomainsService, DomainVerificationService],
})
export class StoresModule {}
