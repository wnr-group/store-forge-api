import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { MonitoringModule } from './modules/monitoring/monitoring.module.js';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { PublicStoreScopeInterceptor } from './common/interceptors/public-store-scope.interceptor.js';
import { StoreScopeInterceptor } from './common/interceptors/store-scope.interceptor.js';
import { AppThrottlerGuard } from './common/guards/app-throttler.guard.js';
import { requestMetaMiddleware } from './common/request-meta.js';
import { CsrfGuard } from './common/guards/csrf.guard.js';
import { FeatureGuard } from './common/guards/feature.guard.js';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard.js';
import { OrganizationContextGuard } from './common/guards/organization-context.guard.js';
import { PermissionsGuard } from './common/guards/permissions.guard.js';
import { PlatformAdminGuard } from './common/guards/platform-admin.guard.js';
import { ResponseInterceptor } from './common/interceptors/response.interceptor.js';
import configuration, { type AppConfig } from './config/configuration.js';
import { envFilePaths } from './config/env-files.js';
import { validateEnv } from './config/env.validation.js';
import { DatabaseModule } from './database/database.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { CategoriesModule } from './modules/categories/categories.module.js';
import { CollectionsModule } from './modules/collections/collections.module.js';
import { CustomersModule } from './modules/customers/customers.module.js';
import { InventoryModule } from './modules/inventory/inventory.module.js';
import { ProductCategoriesModule } from './modules/product-categories/product-categories.module.js';
import { ProductsModule } from './modules/products/products.module.js';
import { RecommendationsModule } from './modules/recommendations/recommendations.module.js';
import { ReviewsModule } from './modules/reviews/reviews.module.js';
import { PlatformAdminModule } from './modules/platform-admin/platform-admin.module.js';
import { PublicModule } from './modules/public/public.module.js';
import { TeamModule } from './modules/team/team.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { CustomerAccountsModule } from './modules/customer-accounts/customer-accounts.module.js';
import { ShipmentsModule } from './modules/shipments/shipments.module.js';
import { ShippingModule } from './modules/shipping/shipping.module.js';
import { TaxModule } from './modules/tax/tax.module.js';
import { CheckoutPaymentsModule } from './modules/checkout-payments/checkout-payments.module.js';
import { IntegrationsModule } from './modules/integrations/integrations.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { MarketingModule } from './modules/marketing/marketing.module.js';
import { PagesModule } from './modules/pages/pages.module.js';
import { ThemesModule } from './modules/themes/themes.module.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { SignupModule } from './modules/signup/signup.module.js';
import { EntitlementsModule } from './modules/entitlements/entitlements.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { OrganizationsModule } from './modules/organizations/organizations.module.js';
import { StorageModule } from './modules/storage/storage.module.js';
import { StoreModule } from './modules/store/store.module.js';
import { StoresModule } from './modules/stores/stores.module.js';
import { StudioModule } from './modules/studio/studio.module.js';
import { UsersModule } from './modules/users/users.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: envFilePaths(),
      load: [configuration],
      validate: validateEnv,
    }),
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => {
        const { ttlMs, limit } = config.get('throttle', { infer: true });
        return { throttlers: [{ ttl: ttlMs, limit }] };
      },
    }),
    DatabaseModule,
    EntitlementsModule,
    AuthModule,
    HealthModule,
    UsersModule,
    OrganizationsModule,
    StoreModule,
    StoresModule,
    StorageModule,
    CategoriesModule,
    CollectionsModule,
    ProductsModule,
    ProductCategoriesModule,
    RecommendationsModule,
    ReviewsModule,
    InventoryModule,
    CustomersModule,
    AnalyticsModule,
    TeamModule,
    PaymentsModule,
    OrdersModule,
    CustomerAccountsModule,
    CheckoutPaymentsModule,
    ShippingModule,
    ShipmentsModule,
    TaxModule,
    MarketingModule,
    ReportsModule,
    IntegrationsModule,
    ThemesModule,
    StudioModule,
    PagesModule,
    PublicModule,
    PlatformAdminModule,
    BillingModule,
    SignupModule,
    MonitoringModule,
  ],
  providers: [
    // Order matters: throttle -> CSRF -> authenticate -> resolve organization -> permission -> plan feature -> platform admin.
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: OrganizationContextGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
    { provide: APP_GUARD, useClass: FeatureGuard },
    { provide: APP_GUARD, useClass: PlatformAdminGuard },
    { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
    { provide: APP_INTERCEPTOR, useClass: StoreScopeInterceptor },
    { provide: APP_INTERCEPTOR, useClass: PublicStoreScopeInterceptor },
  ],
})
export class AppModule implements NestModule {
  /** Client address, user agent and a request id for the audit log and support (common/request-meta.ts). Runs before every guard. */
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(requestMetaMiddleware)
      .forRoutes({ path: '*path', method: RequestMethod.ALL });
  }
}
