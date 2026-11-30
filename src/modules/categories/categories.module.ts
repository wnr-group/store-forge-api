import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { CategoriesController } from './categories.controller.js';
import { CategoriesService } from './categories.service.js';
import { CategoryProductsService } from './category-products.service.js';

@Module({
  imports: [StorageModule],
  controllers: [CategoriesController],
  providers: [CategoriesService, CategoryProductsService],
  exports: [CategoriesService],
})
export class CategoriesModule {}
