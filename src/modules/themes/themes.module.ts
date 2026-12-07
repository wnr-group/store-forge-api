import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { StudioModule } from '../studio/studio.module.js';
import {
  StoreThemeConfigurationController,
  ThemePresetsController,
} from './presets.controller.js';
import { PresetsRepository } from './presets.repository.js';
import { PresetsService } from './presets.service.js';
import { ProductPresentationsController } from './product-presentations.controller.js';
import { ProductPresentationsRepository } from './product-presentations.repository.js';
import { ProductPresentationsService } from './product-presentations.service.js';
import { ReleasesController } from './releases.controller.js';
import { ReleasesRepository } from './releases.repository.js';
import { ReleasesService } from './releases.service.js';
import { TemplatesController } from './templates.controller.js';
import { TemplatesService } from './templates.service.js';
import { StoreThemeController, ThemesController } from './themes.controller.js';
import { ThemesRepository } from './themes.repository.js';
import { ThemesService } from './themes.service.js';

@Module({
  imports: [StudioModule, StorageModule],
  controllers: [
    ThemesController,
    StoreThemeController,
    StoreThemeConfigurationController,
    ThemePresetsController,
    TemplatesController,
    ReleasesController,
    ProductPresentationsController,
  ],
  providers: [
    ThemesRepository,
    ThemesService,
    PresetsRepository,
    PresetsService,
    TemplatesService,
    ReleasesRepository,
    ReleasesService,
    ProductPresentationsRepository,
    ProductPresentationsService,
  ],
})
export class ThemesModule {}
