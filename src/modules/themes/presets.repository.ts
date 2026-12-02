import { Injectable } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { DbTx } from '../../database/database.service.js';
import {
  themePresets,
  type ThemePreset,
} from '../../database/schema/theme-presets.js';

@Injectable()
export class PresetsRepository {
  /** The active presets of a theme, in display order. Archived versions are not offered. */
  async listActive(tx: DbTx, themeId: string): Promise<ThemePreset[]> {
    return tx
      .select()
      .from(themePresets)
      .where(
        and(
          eq(themePresets.themeId, themeId),
          eq(themePresets.status, 'active'),
        ),
      )
      .orderBy(asc(themePresets.sortOrder), asc(themePresets.name));
  }

  /** Every version of every preset of a theme, archived ones too: the colours stores may still hold. */
  async listAll(tx: DbTx, themeId: string): Promise<ThemePreset[]> {
    return tx
      .select()
      .from(themePresets)
      .where(eq(themePresets.themeId, themeId));
  }

  async find(
    tx: DbTx,
    themeId: string,
    presetId: string,
  ): Promise<ThemePreset | null> {
    const [row] = await tx
      .select()
      .from(themePresets)
      .where(
        and(eq(themePresets.id, presetId), eq(themePresets.themeId, themeId)),
      )
      .limit(1);
    return row ?? null;
  }

  async findById(tx: DbTx, presetId: string): Promise<ThemePreset | null> {
    const [row] = await tx
      .select()
      .from(themePresets)
      .where(eq(themePresets.id, presetId))
      .limit(1);
    return row ?? null;
  }

  async setSelected(
    tx: DbTx,
    storeId: string,
    preset: { id: string; version: number },
  ): Promise<void> {
    await tx.execute(sql`
      update public.store_themes
      set selected_preset_id = ${preset.id}, selected_preset_version = ${preset.version}
      where store_id = ${storeId}`);
  }
}
