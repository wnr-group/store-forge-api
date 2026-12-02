import { Injectable } from '@nestjs/common';
import { PAGE_TEMPLATE_KINDS } from '../../database/schema/templates.js';
import { conflict, invalid, notFound } from '../../common/app.exception.js';
import { mapErrors } from '../../common/db-errors.js';
import type { OrgContext } from '../../common/interfaces/request-context.js';
import { DatabaseService, type DbTx } from '../../database/database.service.js';
import type { ThemePreset } from '../../database/schema/theme-presets.js';
import type {
  ApplyPresetDto,
  SaveThemeConfigurationDto,
  SelectedPresetDto,
  ThemeConfigurationDto,
  ThemePresetDetailDto,
  ThemePresetSummaryDto,
  ThemePreviewDto,
} from './presets.dto.js';
import { PresetsRepository } from './presets.repository.js';
import { revisionConflict, TemplatesService } from './templates.service.js';
import { ThemesRepository } from './themes.repository.js';
import {
  documentInvalid,
  issuesToFieldErrors,
  requireStore,
  themeNotFound,
} from './themes.shared.js';
import {
  applyPresetTokens,
  validatePresetTokens,
} from './validation/preset-tokens.js';
import {
  applySectionColors,
  docsOf,
  knownColours,
} from './validation/section-colors.js';
import { validateTemplateDocument } from './validation/template-document.js';

const presetNotFound = () =>
  notFound('That preset could not be found.', 'PRESET_NOT_FOUND');

const notApplied = () =>
  conflict('Choose a theme first.', undefined, 'THEME_NOT_APPLIED');

const swatchesOf = (p: ThemePreset): Record<string, string> =>
  Object.fromEntries(
    Object.entries(p.tokens.colors ?? {}).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
  );

const toSummary = (
  p: ThemePreset,
  selectedId: string | null,
): ThemePresetSummaryDto => ({
  id: p.id,
  presetKey: p.presetKey,
  name: p.name,
  description: p.description,
  version: p.version,
  sortOrder: p.sortOrder,
  previewImageUrl: p.previewImageUrl,
  swatches: swatchesOf(p),
  tokens: p.tokens,
  sectionColors: p.sectionColors,
  isSelected: p.id === selectedId,
});

@Injectable()
export class PresetsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly themes: ThemesRepository,
    private readonly presets: PresetsRepository,
    private readonly templates: TemplatesService,
  ) {}

  async list(
    ctx: OrgContext,
    themeId: string,
  ): Promise<ThemePresetSummaryDto[]> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const theme = await this.themes.findThemeById(tx, themeId);
      if (!theme || theme.status === 'draft') throw themeNotFound();
      const current = await this.themes.getStoreTheme(tx, store.id);
      const selected =
        current?.themeId === themeId ? current.selectedPresetId : null;
      const rows = await this.presets.listActive(tx, themeId);
      return rows.map((p) => toSummary(p, selected));
    });
  }

  async detail(
    ctx: OrgContext,
    themeId: string,
    presetId: string,
  ): Promise<ThemePresetDetailDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const preset = await this.presets.find(tx, themeId, presetId);
      if (!preset) throw presetNotFound();
      const current = await this.themes.getStoreTheme(tx, store.id);
      return toSummary(preset, current?.selectedPresetId ?? null);
    });
  }

  /** The store's theme settings draft next to what is published, and which preset it started from. */
  async configuration(ctx: OrgContext): Promise<ThemeConfigurationDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      return this.buildConfiguration(tx, ctx, store.id);
    });
  }

  async preview(ctx: OrgContext): Promise<ThemePreviewDto> {
    return this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      const row = await this.settingsRow(tx, ctx, store.id);
      return {
        theme: row.draft,
        revision: row.revision,
        storeSlug: store.slug,
      };
    });
  }

  /**
   * Lays the preset's tokens over the store's theme settings DRAFT, keeping every other setting, page and section and
   * the published design as they are. One transaction: the row is locked, so two applies or an apply and a save cannot
   * interleave, and `expectedRevision` turns a lost update into a 409.
   */
  async applyPreset(
    ctx: OrgContext,
    dto: ApplyPresetDto,
  ): Promise<ThemeConfigurationDto> {
    return this.db.withUser(ctx.userId, (tx) =>
      mapErrors(async () => {
        const store = await requireStore(tx, ctx);
        const current = await this.themes.getStoreTheme(tx, store.id);
        if (!current) throw notApplied();
        // Only a preset of the store's own theme can be applied.
        const preset = await this.presets.find(
          tx,
          current.themeId,
          dto.presetId,
        );
        if (!preset || preset.status !== 'active') throw presetNotFound();

        const row = await this.settingsRow(tx, ctx, store.id);
        const locked = await this.themes.lockTemplate(
          tx,
          ctx.tenantId,
          store.id,
          row.id,
        );
        if (!locked) throw notApplied();
        if (
          dto.expectedRevision !== undefined &&
          dto.expectedRevision !== locked.revision
        )
          throw revisionConflict(locked.revision);

        // Tokens are trusted seed data, but go through the same checks a merchant's own edit gets.
        const merged = applyPresetTokens(locked.draft, preset.tokens);
        const issues = [
          ...validatePresetTokens(preset.tokens, ctx.tenantId),
          ...validateTemplateDocument(merged, {
            kind: 'theme_settings',
            tenantId: ctx.tenantId,
          }),
        ];
        if (issues.length)
          throw invalid(
            'This preset cannot be applied.',
            issuesToFieldErrors('theme_settings', issues),
            'PRESET_INVALID',
          );

        await this.themes.updateDraft(tx, {
          tenantId: ctx.tenantId,
          storeId: store.id,
          id: locked.id,
          draft: merged,
          expectedRevision: locked.revision,
        });
        await this.applySectionColorsTo(
          tx,
          ctx,
          store.id,
          current.themeId,
          preset,
        );
        await this.presets.setSelected(tx, store.id, preset);
        return this.buildConfiguration(tx, ctx, store.id);
      }),
    );
  }

  /**
   * Colours the footer, announcement bar and bands of the store's drafts. Only a setting still holding a colour the theme or
   * a preset wrote is changed; a colour the merchant chose is kept. Same transaction and row locks as the theme settings.
   */
  private async applySectionColorsTo(
    tx: DbTx,
    ctx: OrgContext,
    storeId: string,
    themeId: string,
    preset: ThemePreset,
  ): Promise<void> {
    const rules = preset.sectionColors;
    if (!rules.length) return;
    const theme = await this.themes.findThemeById(tx, themeId);
    if (!theme) return;
    const all = await this.presets.listAll(tx, themeId);
    const known = knownColours(
      theme.documents as Record<string, unknown>,
      all.flatMap((p) => p.sectionColors),
    );
    const rows = await this.themes.listTemplates(tx, ctx.tenantId, storeId);
    for (const kind of docsOf(rules)) {
      const isPage = (PAGE_TEMPLATE_KINDS as readonly string[]).includes(kind);
      const target = rows.find(
        (r) =>
          r.kind === kind && r.status === 'active' && (!isPage || r.isDefault),
      );
      if (!target) continue;
      const locked = await this.themes.lockTemplate(
        tx,
        ctx.tenantId,
        storeId,
        target.id,
      );
      if (!locked) continue;
      const out = applySectionColors(locked.draft, kind, rules, known);
      if (!out.changed) continue;
      const issues = validateTemplateDocument(out.doc, {
        kind,
        tenantId: ctx.tenantId,
      });
      if (issues.length)
        throw invalid(
          'This preset cannot be applied.',
          issuesToFieldErrors(kind, issues),
          'PRESET_INVALID',
        );
      await this.themes.updateDraft(tx, {
        tenantId: ctx.tenantId,
        storeId,
        id: locked.id,
        draft: out.doc as Record<string, unknown>,
        expectedRevision: locked.revision,
      });
    }
  }

  /** Saves customisations through the template draft path, so validation and the revision lock are shared. */
  async saveDraft(
    ctx: OrgContext,
    dto: SaveThemeConfigurationDto,
  ): Promise<ThemeConfigurationDto> {
    const id = await this.db.withUser(ctx.userId, async (tx) => {
      const store = await requireStore(tx, ctx);
      return (await this.settingsRow(tx, ctx, store.id)).id;
    });
    const issues = validateTemplateDocument(dto.document, {
      kind: 'theme_settings',
      tenantId: ctx.tenantId,
    });
    if (issues.length) throw documentInvalid('theme_settings', issues);
    await this.templates.saveDraft(ctx, id, {
      document: dto.document,
      expectedRevision: dto.expectedRevision,
    });
    return this.configuration(ctx);
  }

  private async settingsRow(tx: DbTx, ctx: OrgContext, storeId: string) {
    const rows = await this.themes.listTemplates(tx, ctx.tenantId, storeId);
    const row = rows.find(
      (r) => r.kind === 'theme_settings' && r.status === 'active',
    );
    if (!row) throw notApplied();
    return row;
  }

  private async buildConfiguration(
    tx: DbTx,
    ctx: OrgContext,
    storeId: string,
  ): Promise<ThemeConfigurationDto> {
    const row = await this.settingsRow(tx, ctx, storeId);
    const assignment = await this.themes.getStoreTheme(tx, storeId);
    const theme = assignment
      ? await this.themes.findThemeById(tx, assignment.themeId)
      : null;
    let selectedPreset: SelectedPresetDto | null = null;
    if (assignment?.selectedPresetId) {
      const p = await this.presets.findById(tx, assignment.selectedPresetId);
      if (p)
        selectedPreset = {
          id: p.id,
          presetKey: p.presetKey,
          name: p.name,
          version: assignment.selectedPresetVersion ?? p.version,
        };
    }
    return {
      theme: theme
        ? {
            id: theme.id,
            slug: theme.slug,
            name: theme.name,
            description: theme.description,
            industry: theme.industry,
            version: theme.version,
            previewImage: theme.previewImage,
            isCurrent: true,
          }
        : null,
      selectedPreset,
      draft: {
        revision: row.revision,
        document: row.draft,
        updatedAt: row.updatedAt,
      },
      published:
        row.publishedDocument && row.publishedVersionNumber !== null
          ? {
              versionNumber: row.publishedVersionNumber,
              publishedAt: row.publishedAt!,
              document: row.publishedDocument,
            }
          : null,
      hasUnpublishedChanges: row.state !== 'published',
    };
  }
}
