import { connectToDatabase, isDbConfigured } from '../client';
import { SettingModel } from '../models/Setting';
import { GAME_CATEGORIES } from '../../chat/game-catalog';

type SettingsCacheState = {
  settingsCache: Map<string, any>;
  isInitialized: boolean;
  lastSyncedAt: number;
};

declare global {
  // eslint-disable-next-line no-var
  var __wapSettingsCache: SettingsCacheState | undefined;
}

const SETTINGS_SYNC_TTL_MS = 10 * 1000;

// Share runtime settings across Next.js server chunks via globalThis
const settingsState: SettingsCacheState =
  globalThis.__wapSettingsCache ||
  (globalThis.__wapSettingsCache = {
    settingsCache: new Map<string, any>([
      ['kokos_pubg_auto_fulfill', false],
      ['kokos_fallback_to_telegram', true],
      ['pinex_ff_auto_fulfill', true],
      ['zinipay_auto_payment', true],
      ['disabled_categories', []]
    ]),
    isInitialized: false,
    lastSyncedAt: 0
  });

const { settingsCache } = settingsState;

export const settingsRepository = {
  /**
   * Initialize settings cache from database
   */
  async initSettings(forceRefresh = false): Promise<void> {
    const now = Date.now();
    if (!forceRefresh && settingsState.isInitialized && (now - settingsState.lastSyncedAt < SETTINGS_SYNC_TTL_MS)) {
      return;
    }
    if (isDbConfigured()) {
      try {
        const conn = await connectToDatabase();
        if (!conn) {
          settingsState.isInitialized = true;
          return;
        }
        const docs = await SettingModel.find().lean();
        if (docs && Array.isArray(docs)) {
          for (const row of docs) {
            settingsCache.set(row.key, row.value);
          }
        }
        settingsState.isInitialized = true;
        settingsState.lastSyncedAt = Date.now();
        return;
      } catch (err) {
        console.warn('[SettingsRepository init error]:', err);
      }
    }
    settingsState.isInitialized = true;
    settingsState.lastSyncedAt = Date.now();
  },

  /**
   * Get a setting synchronously from cache (or defaultValue)
   */
  getCachedSetting<T = any>(key: string, defaultValue: T): T {
    if (settingsCache.has(key)) {
      return settingsCache.get(key) as T;
    }
    return defaultValue;
  },

  /**
   * Helper: Check if Kokos PUBG UID Auto-Fulfill is active
   */
  isKokosAutoFulfillEnabled(): boolean {
    return Boolean(this.getCachedSetting('kokos_pubg_auto_fulfill', false));
  },

  /**
   * Helper: Check if Pinex Free Fire Auto-Fulfill is active
   */
  isPinexAutoFulfillEnabled(): boolean {
    return Boolean(this.getCachedSetting('pinex_ff_auto_fulfill', true));
  },

  /**
   * Helper: Check if ZiniPay Automatic Payment Link & Verification is active
   */
  isZiniPayAutoPaymentEnabled(): boolean {
    return Boolean(this.getCachedSetting('zinipay_auto_payment', true));
  },

  /**
   * Helper: Resolve either a category ID ('game_pubg_login') or code ('pubg_login') to its canonical ID
   */
  resolveCategoryId(categoryIdOrCode: string): string {
    const clean = String(categoryIdOrCode || '').trim();
    if (!clean) return '';
    const match = GAME_CATEGORIES.find(c => c.id === clean || c.code === clean);
    return match ? match.id : clean;
  },

  /**
   * Helper: List of currently disabled (paused) category IDs
   */
  getDisabledCategoryIds(): string[] {
    const raw = this.getCachedSetting<unknown>('disabled_categories', []);
    if (!Array.isArray(raw)) return [];
    const unique = new Set<string>();
    for (const item of raw) {
      const id = this.resolveCategoryId(String(item || ''));
      if (id) unique.add(id);
    }
    return Array.from(unique);
  },

  /**
   * Helper: Check whether a category is enabled (ON) on WhatsApp (defaults to true)
   */
  isCategoryEnabled(categoryIdOrCode: string): boolean {
    const canonicalId = this.resolveCategoryId(categoryIdOrCode);
    if (!canonicalId) return true;
    return !this.getDisabledCategoryIds().includes(canonicalId);
  },

  /**
   * Toggle a category ON or OFF without mutating individual package active flags
   */
  async setCategoryEnabled(
    categoryIdOrCode: string,
    enabled: boolean
  ): Promise<{ success: boolean; categoryId: string; isActive: boolean; disabledCategories: string[] }> {
    await this.initSettings(true);
    const canonicalId = this.resolveCategoryId(categoryIdOrCode);
    const disabledSet = new Set(this.getDisabledCategoryIds());

    if (enabled) {
      disabledSet.delete(canonicalId);
    } else if (canonicalId) {
      disabledSet.add(canonicalId);
    }

    const nextList = Array.from(disabledSet);
    const ok = await this.setSetting(
      'disabled_categories',
      nextList,
      'Categories temporarily paused/disabled on WhatsApp'
    );
    return {
      success: ok,
      categoryId: canonicalId,
      isActive: enabled,
      disabledCategories: nextList
    };
  },

  /**
   * Get all settings as an object
   */
  async getAllSettings(): Promise<Record<string, any>> {
    await this.initSettings();
    const result: Record<string, any> = {};
    for (const [key, val] of settingsCache.entries()) {
      result[key] = val;
    }
    return result;
  },

  /**
   * Set and persist a setting
   */
  async setSetting(key: string, value: any, description?: string): Promise<boolean> {
    settingsCache.set(key, value);
    settingsState.lastSyncedAt = Date.now();

    if (isDbConfigured()) {
      try {
        await connectToDatabase();
        await SettingModel.findOneAndUpdate(
          { key },
          {
            $set: {
              value,
              description: description || null,
              updated_at: new Date().toISOString()
            }
          },
          { upsert: true }
        );
        return true;
      } catch (err) {
        console.error(`[SettingsRepository error updating ${key}]:`, err);
        return false;
      }
    }
    return true;
  }
};
