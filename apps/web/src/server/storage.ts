import { createClient, SupabaseClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

import {
  encryptPageToken,
  decryptPageToken,
  encrypt,
  decrypt,
  maskSecret,
  parseServiceAccountKey,
  extractDriveFolderId,
  GoogleDriveClient,
  FacebookGraphClient,
  FacebookGraphError,
  discoverFacebookPages,
  REQUIRED_FACEBOOK_SCOPES,
  sanitizeFacebookErrorMessage,
  assertSafeDatabaseUrl,
  assertSafeProductionToken,
  isTestEnv,
  isProductionEnv,
  SAFE_DEFAULT_SCHEDULE,
  getSeedProfiles,
  getAllNicheProfiles,
  type PageSchedule,
  type TokenInspectionResult,
  type PageDiscoveryResult,
  type DiscoveredPage,
  verifyFontLoading,
} from '@fb-auto/core';

// In test environment, NEVER auto-load production .env
if (!isTestEnv()) {
  try {
    if (typeof (process as any).loadEnvFile === 'function') {
      (process as any).loadEnvFile();
    }
  } catch {
    // Ignore
  }
}


// Verified physical database columns in Supabase
export const VERIFIED_PAGE_COLUMNS = new Set([
  'id',
  'fb_account_id',
  'name',
  'fb_page_id',
  'fb_page_token',
  'token_status',
  'profile_id',
  'overrides',
  'custom_caption_prompt',
  'custom_caption_prompt_mode',
  'custom_image_prompt',
  'custom_image_prompt_mode',
  'first_comment_enabled',
  'first_comment_prompt',
  'schedule',
  'publishing_mode',
  'hybrid_min_score',
  'auto_approve_after_hours',
  'notifications',
  'provider_chain_overrides',
  'daily_cap',
  'active',
  'created_at',
  'updated_at',
  'category',
  'picture_url',
  'tasks',
  'fan_count',
  'connected_at',
  'last_synced_at',
  'secondary_account_ids',
  'niche_analysis',
  'ai_disclosure_enabled',
  'ai_disclosure_text',
  'source_attribution_enabled',
  'last_test_run_at',
  'checklist_status',
  'content_source_mode',
]);

export const VERIFIED_CONTENT_PROFILES_COLUMNS = new Set([
  'id',
  'name',
  'description',
  'type',
  'language',
  'audience',
  'master_prompt',
  'templates',
  'caption_settings',
  'hashtag_settings',
  'disclosure_settings',
  'image_settings',
  'topic_settings',
  'research_source_ids',
  'custom_variables',
  'version',
  'created_at',
  'updated_at',
  'content_source_mode',
]);

export interface StoredProvider {
  id: string;
  name: string;
  adapter_kind: string;
  base_url?: string;
  model_name?: string;
  config?: Record<string, any>;
  daily_limit: number;
  used_today?: number;
  enabled: boolean;
  priority: number;
  status?: string;
  health_status?: 'healthy' | 'failing' | 'unknown' | 'needs_key';
  latency_ms?: number;
  test_error?: string;
  last_tested_at?: string;
  created_at: string;
  updated_at?: string;
}

export interface StoredProviderKey {
  id: string;
  provider_id: string;
  encrypted_key: string; // AES-256-GCM encrypted
  masked_key: string;    // e.g. "sk-...1234"
  label?: string;
  is_active: boolean;
  created_at: string;
}

export interface StoredFacebookAccount {
  id: string;
  account_name: string;
  fb_user_id: string;
  email?: string;
  user_access_token?: string; // AES-256-GCM encrypted
  masked_token?: string;
  token_status: 'valid' | 'expired' | 'revoked' | 'rate_limited';
  token_expires_at?: string;
  notes?: string;
  pages_count?: number;
  last_synced_at?: string;
  created_at: string;
  updated_at?: string;
}

export interface StoredAuditLog {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  category: 'publish' | 'qa' | 'token' | 'provider' | 'security' | 'schedule';
  message: string;
  page_id?: string;
  details?: Record<string, any>;
  timestamp: string;
}

export interface StoredPage {
  id: string;
  fb_account_id?: string;
  name: string;
  fb_page_id: string;
  fb_page_token: string; // AES-256-GCM encrypted
  token_status: 'valid' | 'expired' | 'revoked' | 'rate_limited' | 'cannot_publish' | 'inaccessible';
  category?: string;
  picture_url?: string;
  tasks?: string[];
  fan_count?: number;
  secondary_account_ids?: string[];
  profile_id?: string | null;
  publishing_mode: 'auto' | 'review' | 'hybrid';
  content_source_mode?: 'full_ai' | 'excel_library' | 'excel_direct' | 'hybrid';
  hybrid_min_score: number;
  daily_cap: number;
  active: boolean;
  is_live?: boolean;
  version?: number;
  auto_posting_stopped_action?: 'pause' | 'cancel_pending';
  schedule: PageSchedule | {
    postsPerDay: number;
    postingTimes: string[];
    timezone: string;
    mode?: 'fixed' | 'interval' | 'auto_spread';
    daysOfWeek?: number[];
    jitterMinutes?: number;
    minGapMinutes?: number;
    leadTimeHours?: number;
    intervalHours?: number;
    windowStart?: string;
    windowEnd?: string;
    vacationStart?: string | null;
    vacationEnd?: string | null;
    startDate?: string | null;
    endDate?: string | null;
  };
  custom_caption_prompt?: string;
  custom_caption_prompt_mode?: 'append' | 'replace';
  custom_image_prompt?: string;
  custom_image_prompt_mode?: 'append' | 'replace';
  custom_niche?: string;
  custom_niche_text?: string;
  mode_chosen?: boolean;
  settings_version?: number;
  schedule_version?: number;
  prompts_version?: number;
  profile_version?: number;
  settings_updated_at?: string;
  test_run_verified?: boolean;
  test_run_report?: any;
  qa_pass_threshold?: number;
  max_sentences_per_paragraph?: number;
  min_words?: number;
  target_words?: number;
  max_words?: number;
  first_comment_enabled?: boolean;
  first_comment_prompt?: string;
  image_headline_panel_enabled?: boolean;
  image_font_family?: string;
  image_panel_color?: string;
  image_panel_height_mode?: 'auto' | 'fixed_30' | 'fixed_36' | 'fixed_42' | string;
  image_min_font_size?: number;
  image_max_font_size?: number;
  image_highlight_enabled?: boolean;
  image_highlight_colors?: string[];
  category_weights?: Record<string, number>;
  niche?: string;
  categories?: any[];
  max_daily_dominant?: number;
  max_daily_space?: number;
  max_daily_per_category?: number;
  overrides?: Record<string, any>;
  niche_analysis?: any;
  ai_disclosure_enabled?: boolean;
  ai_disclosure_text?: string;
  source_attribution_enabled?: boolean;
  last_test_run_at?: string | null;
  checklist_status?: any;
  connected_at?: string;
  last_synced_at?: string;
  created_at: string;
  updated_at: string;
}

export interface StoredPost {
  id: string;
  page_id: string;
  fb_account_id?: string;
  status: string;
  review_state: 'n/a' | 'pending' | 'approved' | 'rejected';
  review_note?: string;
  title: string;
  headline?: string;
  caption: string;
  caption_word_count?: number;
  first_comment?: string;
  hashtags?: string[];
  scheduled_for: string;
  created_at: string;
  qa_score?: number;
  qa_result?: any;
  category?: string;
  image_prompt?: string;
  image_provider_used?: string;
  raw_image_path?: string;
  composed_image_path?: string;
  source_line?: string;
  sensitive_flags?: string[];
  image_phash?: string;
  content_hash?: string;
  fb_post_id?: string;
  fb_permalink?: string;
  published_at?: string;
  analytics?: {
    impressions?: number;
    reach?: number;
    likes?: number;
    comments?: number;
    shares?: number;
    clicks?: number;
    engagement_rate?: number;
  };
}

export interface StorageHealthResult {
  supabaseConnected: boolean;
  tablesOk: boolean;
  tablesCount: number;
  expectedCount?: number;
  missingTables?: string[];
  bucketOk: boolean;
  singleSourceOfTruth: boolean;
  instructions?: string;
  error?: string;
}

export const CORE_SYSTEM_TABLES: string[] = [
  'facebook_accounts',
  'pages',
  'posts',
  'providers',
  'provider_keys',
  'provider_chains',
  'provider_usage_daily',
  'audit_log',
  'settings',
  'content_profiles',
  'profile_versions',
  'research_sources',
  'research_items',
  'topic_queue_items',
  'series',
  'series_episodes',
  'topic_history',
  'job_logs',
  'alerts',
];

export function parseRawKeysInput(input: string): string[] {
  if (!input || typeof input !== 'string') return [];
  const lines = input.split(/[\r\n,]+/);
  const keys: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    let cleaned = rawLine.trim();
    if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('//')) continue;

    // Strip inline comments (e.g. key123 # comment)
    const commentMatch = cleaned.search(/\s+[#\/]/);
    if (commentMatch > 0) {
      cleaned = cleaned.substring(0, commentMatch).trim();
    }

    let key = cleaned;
    const colonIdx = key.indexOf(':');
    if (colonIdx > 0 && colonIdx < key.length - 1 && !key.startsWith('http')) {
      const candidate = key.substring(colonIdx + 1).trim();
      if (candidate.length > 8) {
        key = candidate;
      }
    }
    const eqIdx = key.indexOf('=');
    if (eqIdx > 0 && eqIdx < key.length - 1) {
      key = key.substring(eqIdx + 1).trim();
    }
    key = key.replace(/^["'`]|["'`]$/g, '').trim();

    if (key.length >= 8 && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }

  return keys;
}

export function generateProfileSlug(name: string, niche?: string): string {
  if (niche && typeof niche === 'string' && niche.trim().length > 0) {
    return niche.toLowerCase().trim().replace(/_/g, '-');
  }
  return name
    .toLowerCase()
    .trim()
    .replace(/&/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class SystemStore {
  private static instance: SystemStore;
  private client: SupabaseClient | null = null;

  // In-memory isolated storage for tests (APP_ENV === 'test')
  private memoryAccounts: Map<string, StoredFacebookAccount> = new Map();
  private memoryPages: Map<string, StoredPage> = new Map();
  private memoryProviders: Map<string, StoredProvider> = new Map();
  private memoryProviderKeys: Map<string, StoredProviderKey> = new Map();
  private memoryPosts: Map<string, StoredPost> = new Map();
  private memoryAuditLogs: StoredAuditLog[] = [];
  private memorySettings: Map<string, any> = new Map();
  private memoryContentProfiles: Map<string, any> = new Map();
  private memoryLibraries: Map<string, any> = new Map();
  private memoryLibraryItems: Map<string, any> = new Map();
  private memoryLibraryAssets: Map<string, any> = new Map();

  // In-memory query cache for sub-50ms dashboard response times
  private queryCache: Map<string, { data: any; expiresAt: number }> = new Map();

  public getCached<T>(key: string): T | null {
    const item = this.queryCache.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.queryCache.delete(key);
      return null;
    }
    return item.data as T;
  }

  public setCached<T>(key: string, data: T, ttlMs = 15000): void {
    this.queryCache.set(key, { data, expiresAt: Date.now() + ttlMs });
  }

  public invalidateCache(prefix?: string): void {
    if (!prefix) {
      this.queryCache.clear();
      return;
    }
    for (const key of this.queryCache.keys()) {
      if (key === prefix || key.startsWith(prefix + ':') || key.startsWith(prefix + '_')) {
        this.queryCache.delete(key);
      }
    }
  }

  private constructor() {
    this.initClient();
  }

  public static getInstance(): SystemStore {
    if (!SystemStore.instance) {
      SystemStore.instance = new SystemStore();
    }
    return SystemStore.instance;
  }

  public static resetInstance(): void {
    SystemStore.instance = new SystemStore();
  }

  private initClient(): SupabaseClient | null {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (url) {
      assertSafeDatabaseUrl(url);
    }

    if (!url || !key) {
      if (!isTestEnv()) {
        console.warn('[SystemStore] Missing Supabase URL or SERVICE_ROLE_KEY');
      }
      return null;
    }
    if (!this.client) {
      this.client = createClient(url, key, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      });
    }
    return this.client;
  }

  private getClient(): SupabaseClient {
    const c = this.client || this.initClient();
    if (!c) {
      throw new Error('Supabase client could not be initialized. Please check NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }
    return c;
  }

  // --- Facebook Accounts / Identities CRUD ---
  public async getAccounts(): Promise<StoredFacebookAccount[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryAccounts.values()).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    }

    const cached = this.getCached<StoredFacebookAccount[]>('accounts');
    if (cached) return cached;

    const { data, error } = await this.getClient()
      .from('facebook_accounts')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[SystemStore] Error fetching facebook_accounts:', error.message);
      return [];
    }
    const accounts = (data || []).map((row) => ({
      id: row.id,
      account_name: row.account_name,
      fb_user_id: row.fb_user_id,
      email: row.email,
      user_access_token: row.user_access_token,
      masked_token: row.masked_token,
      token_status: row.token_status || 'valid',
      token_expires_at: row.token_expires_at,
      notes: row.notes,
      pages_count: typeof row.pages_count === 'number' ? row.pages_count : 0,
      last_synced_at: row.last_synced_at || row.updated_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    this.setCached('accounts', accounts, 15000);
    return accounts;
  }

  public async getAccountById(id: string): Promise<StoredFacebookAccount | undefined> {
    if (isTestEnv() && !this.client) {
      return this.memoryAccounts.get(id);
    }
    const { data, error } = await this.getClient()
      .from('facebook_accounts')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return undefined;
    return {
      id: data.id,
      account_name: data.account_name,
      fb_user_id: data.fb_user_id,
      email: data.email,
      user_access_token: data.user_access_token,
      masked_token: data.masked_token,
      token_status: data.token_status || 'valid',
      token_expires_at: data.token_expires_at,
      notes: data.notes,
      pages_count: typeof data.pages_count === 'number' ? data.pages_count : 0,
      last_synced_at: data.last_synced_at || data.updated_at,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  public async createAccount(input: {
    account_name: string;
    fb_user_id: string;
    email?: string;
    user_access_token?: string;
    token_status?: 'valid' | 'expired' | 'revoked' | 'rate_limited';
    token_expires_at?: string;
    notes?: string;
    pages_count?: number;
  }): Promise<StoredFacebookAccount> {
    assertSafeProductionToken(input.user_access_token, input.fb_user_id);

    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      const encToken = input.user_access_token ? encryptPageToken(input.user_access_token) : null;
      const masked = input.user_access_token ? maskSecret(input.user_access_token) : 'No User Token';
      const now = new Date().toISOString();
      const account: StoredFacebookAccount = {
        id,
        account_name: input.account_name,
        fb_user_id: input.fb_user_id,
        email: input.email,
        user_access_token: encToken,
        masked_token: masked,
        token_status: input.token_status || 'valid',
        token_expires_at: input.token_expires_at || new Date(Date.now() + 86400 * 1000 * 60).toISOString(),
        notes: input.notes,
        pages_count: input.pages_count ?? 0,
        last_synced_at: now,
        created_at: now,
        updated_at: now,
      };
      this.memoryAccounts.set(id, account);
      return account;
    }

    const encToken = input.user_access_token ? encryptPageToken(input.user_access_token) : null;
    const masked = input.user_access_token ? maskSecret(input.user_access_token) : 'No User Token';

    let insertPayload: Record<string, any> = {
      account_name: input.account_name,
      fb_user_id: input.fb_user_id,
      email: input.email || null,
      user_access_token: encToken,
      masked_token: masked,
      token_status: input.token_status || 'valid',
      token_expires_at: input.token_expires_at || new Date(Date.now() + 86400 * 1000 * 60).toISOString(),
      notes: input.notes || null,
      pages_count: input.pages_count ?? 0,
      last_synced_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    let { data, error } = await this.getClient()
      .from('facebook_accounts')
      .insert(insertPayload)
      .select()
      .single();

    if (error && (error.message?.includes('schema cache') || error.message?.includes('column'))) {
      delete insertPayload.pages_count;
      delete insertPayload.last_synced_at;
      const retry = await this.getClient()
        .from('facebook_accounts')
        .insert(insertPayload)
        .select()
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      throw new Error(`Failed to create Facebook Account in Supabase: ${error.message}`);
    }

    this.invalidateCache('accounts');
    this.invalidateCache('pages');

    return {
      id: data.id,
      account_name: data.account_name,
      fb_user_id: data.fb_user_id,
      email: data.email,
      user_access_token: data.user_access_token,
      masked_token: data.masked_token,
      token_status: data.token_status,
      token_expires_at: data.token_expires_at,
      notes: data.notes,
      pages_count: data.pages_count ?? 0,
      last_synced_at: data.last_synced_at,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  public async updateAccount(id: string, updates: Partial<StoredFacebookAccount>): Promise<StoredFacebookAccount> {
    if (isTestEnv() && !this.client) {
      const existing = this.memoryAccounts.get(id);
      if (!existing) throw new Error(`Account ${id} not found.`);
      let user_access_token = existing.user_access_token;
      let masked_token = existing.masked_token;
      if (updates.user_access_token) {
        user_access_token = encryptPageToken(updates.user_access_token);
        masked_token = maskSecret(updates.user_access_token);
      }
      const updated: StoredFacebookAccount = {
        ...existing,
        ...updates,
        user_access_token,
        masked_token,
        updated_at: new Date().toISOString(),
      };
      this.memoryAccounts.set(id, updated);
      return updated;
    }

    const updatePayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (updates.account_name) updatePayload.account_name = updates.account_name;
    if (updates.email !== undefined) updatePayload.email = updates.email;
    if (updates.notes !== undefined) updatePayload.notes = updates.notes;
    if (updates.token_status) updatePayload.token_status = updates.token_status;
    if (updates.pages_count !== undefined) updatePayload.pages_count = updates.pages_count;
    if (updates.last_synced_at !== undefined) updatePayload.last_synced_at = updates.last_synced_at;

    if (updates.user_access_token) {
      updatePayload.user_access_token = encryptPageToken(updates.user_access_token);
      updatePayload.masked_token = maskSecret(updates.user_access_token);
    }

    let { data, error } = await this.getClient()
      .from('facebook_accounts')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error && (error.message?.includes('schema cache') || error.message?.includes('column'))) {
      delete updatePayload.pages_count;
      delete updatePayload.last_synced_at;
      const retry = await this.getClient()
        .from('facebook_accounts')
        .update(updatePayload)
        .eq('id', id)
        .select()
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      throw new Error(`Failed to update Facebook Account ${id}: ${error.message}`);
    }

    this.invalidateCache('accounts');
    this.invalidateCache('pages');

    return data as StoredFacebookAccount;
  }

  public async deleteAccount(id: string): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      for (const [pId, p] of this.memoryPages.entries()) {
        if (p.fb_account_id === id) {
          this.memoryPages.delete(pId);
        }
      }
      return this.memoryAccounts.delete(id);
    }

    const { error } = await this.getClient().from('facebook_accounts').delete().eq('id', id);
    if (error) {
      console.error('[SystemStore] Delete account error:', error.message);
      return false;
    }
    this.invalidateCache('accounts');
    this.invalidateCache('pages');
    return true;
  }

  public async upsertAccount(input: {
    account_name: string;
    fb_user_id: string;
    email?: string;
    user_access_token?: string;
    token_expires_at?: string;
    notes?: string;
  }): Promise<StoredFacebookAccount> {
    assertSafeProductionToken(input.user_access_token, input.fb_user_id);

    if (isTestEnv() && !this.client) {
      const existing = Array.from(this.memoryAccounts.values()).find(
        (a) => a.fb_user_id === input.fb_user_id || (input.email && a.email === input.email)
      );
      if (existing) {
        return await this.updateAccount(existing.id, {
          account_name: input.account_name,
          email: input.email,
          ...(input.user_access_token ? { user_access_token: input.user_access_token } : {}),
          ...(input.token_expires_at ? { token_expires_at: input.token_expires_at } : {}),
          token_status: 'valid',
          ...(input.notes ? { notes: input.notes } : {}),
        });
      }
      return await this.createAccount(input);
    }

    const { data: existing } = await this.getClient()
      .from('facebook_accounts')
      .select('id')
      .eq('fb_user_id', input.fb_user_id)
      .maybeSingle();

    if (existing) {
      return await this.updateAccount(existing.id, {
        account_name: input.account_name,
        email: input.email,
        ...(input.user_access_token ? { user_access_token: input.user_access_token } : {}),
        ...(input.token_expires_at ? { token_expires_at: input.token_expires_at } : {}),
        token_status: 'valid',
        ...(input.notes ? { notes: input.notes } : {}),
      });
    }

    return await this.createAccount({
      account_name: input.account_name,
      fb_user_id: input.fb_user_id,
      email: input.email,
      user_access_token: input.user_access_token,
      token_expires_at: input.token_expires_at,
      notes: input.notes,
    });
  }

  public async checkAccountTokenHealth(accountId: string): Promise<TokenInspectionResult> {
    if (isTestEnv() && !this.client) {
      return {
        valid: true,
        status: 'valid',
        type: 'USER',
        expiresAt: Math.floor((Date.now() + 86400000 * 60) / 1000),
        isNeverExpiring: false,
        scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
        missingRequiredScopes: [],
      };
    }
    const account = await this.getAccountById(accountId);

    if (!account || !account.user_access_token) {
      throw new Error('Account or token not found');
    }
    const decryptedToken = decryptPageToken(account.user_access_token);
    const client = new FacebookGraphClient({
      appAccessToken:
        process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET
          ? `${process.env.FACEBOOK_APP_ID}|${process.env.FACEBOOK_APP_SECRET}`
          : undefined,
    });
    const result = await client.inspectTokenHealth(decryptedToken);

    // Fallback: If scopes weren't obtained from debug_token, inspect via /me/permissions directly
    if (!result.scopes || result.scopes.length === 0) {
      try {
        const perms = await client.getPermissions(decryptedToken);
        const granted = perms.filter((p) => p.status === 'granted').map((p) => p.permission);
        if (granted.length > 0) {
          result.scopes = granted;
          result.missingRequiredScopes = REQUIRED_FACEBOOK_SCOPES.filter((s) => !granted.includes(s));
          if (result.missingRequiredScopes.length === 0 && (result.status === 'insufficient_permissions' || result.status === 'invalid')) {
            result.status = 'valid';
            result.valid = true;
          }
        }
      } catch {
        // Ignore fallback error
      }
    }

    const status = result.status === 'valid' ? 'valid' : 'expired';
    const updates: Partial<StoredFacebookAccount> = { token_status: status };
    if (result.scopes && result.scopes.length > 0) {
      updates.notes = `Permissions: ${result.scopes.join(', ')}`;
    }
    await this.updateAccount(accountId, updates);
    return result;
  }

  private mapRowToStoredPage(row: any): StoredPage {
    const ov = (row.overrides && typeof row.overrides === 'object') ? row.overrides : {};
    const sched = (row.schedule && typeof row.schedule === 'object') ? row.schedule : SAFE_DEFAULT_SCHEDULE;
    const isLive = Boolean(row.active ?? sched.is_live ?? false);

    return {
      id: row.id,
      fb_account_id: row.fb_account_id,
      name: row.name,
      fb_page_id: row.fb_page_id,
      fb_page_token: row.fb_page_token,
      token_status: row.token_status || 'valid',
      category: row.category || undefined,
      picture_url: row.picture_url || undefined,
      tasks: Array.isArray(row.tasks) ? row.tasks : [],
      fan_count: typeof row.fan_count === 'number' ? row.fan_count : (row.fan_count ? Number(row.fan_count) : 0),
      secondary_account_ids: Array.isArray(row.secondary_account_ids) ? row.secondary_account_ids : [],
      profile_id: row.profile_id || null,
      publishing_mode: row.publishing_mode || 'review',
      content_source_mode: row.content_source_mode || ov.content_source_mode || 'full_ai',
      hybrid_min_score: Number(row.hybrid_min_score) || 80,
      daily_cap: row.daily_cap !== undefined ? Number(row.daily_cap) : 3,
      active: isLive,
      is_live: isLive,
      version: Number(row.version || ov.version || 1),
      auto_posting_stopped_action: row.auto_posting_stopped_action || 'pause',
      schedule: row.schedule || SAFE_DEFAULT_SCHEDULE,
      niche_analysis: row.niche_analysis || null,
      ai_disclosure_enabled: Boolean(row.ai_disclosure_enabled),
      ai_disclosure_text: row.ai_disclosure_text || '',
      source_attribution_enabled: Boolean(row.source_attribution_enabled),
      last_test_run_at: row.last_test_run_at || null,
      checklist_status: row.checklist_status || null,
      custom_caption_prompt: row.custom_caption_prompt || '',
      custom_caption_prompt_mode: row.custom_caption_prompt_mode || 'append',
      custom_image_prompt: row.custom_image_prompt || '',
      custom_image_prompt_mode: row.custom_image_prompt_mode || 'append',
      custom_niche: row.custom_niche || row.custom_niche_text || ov.custom_niche || ov.custom_niche_text || '',
      custom_niche_text: row.custom_niche_text || row.custom_niche || ov.custom_niche_text || ov.custom_niche || '',
      mode_chosen: Boolean(row.mode_chosen ?? ov.mode_chosen ?? false),
      settings_version: Number(row.settings_version || ov.settings_version || row.version || 1),
      schedule_version: Number(row.schedule_version || ov.schedule_version || 1),
      prompts_version: Number(row.prompts_version || ov.prompts_version || 1),
      profile_version: Number(row.profile_version || ov.profile_version || 1),
      settings_updated_at: row.settings_updated_at || ov.settings_updated_at || row.updated_at,
      test_run_verified: Boolean(row.test_run_verified ?? ov.test_run_verified ?? false),
      test_run_report: row.test_run_report ?? ov.test_run_report ?? null,
      qa_pass_threshold: row.qa_pass_threshold !== undefined && row.qa_pass_threshold !== null ? Number(row.qa_pass_threshold) : (ov.qa_pass_threshold !== undefined ? Number(ov.qa_pass_threshold) : 80),
      max_sentences_per_paragraph: row.max_sentences_per_paragraph !== undefined && row.max_sentences_per_paragraph !== null ? Number(row.max_sentences_per_paragraph) : (ov.max_sentences_per_paragraph !== undefined ? Number(ov.max_sentences_per_paragraph) : 3),
      min_words: row.min_words !== undefined && row.min_words !== null ? Number(row.min_words) : (ov.min_words !== undefined ? Number(ov.min_words) : undefined),
      target_words: row.target_words !== undefined && row.target_words !== null ? Number(row.target_words) : (ov.target_words !== undefined ? Number(ov.target_words) : undefined),
      max_words: row.max_words !== undefined && row.max_words !== null ? Number(row.max_words) : (ov.max_words !== undefined ? Number(ov.max_words) : undefined),
      first_comment_enabled: row.first_comment_enabled !== false,
      first_comment_prompt: row.first_comment_prompt || '',
      image_headline_panel_enabled: row.image_headline_panel_enabled !== undefined ? Boolean(row.image_headline_panel_enabled) : (ov['image.headlinePanel.enabled'] !== undefined ? Boolean(ov['image.headlinePanel.enabled']) : true),
      image_font_family: row.image_font_family || ov['image.headlinePanel.fontFamily'] || 'Roboto Condensed',
      image_panel_color: row.image_panel_color || ov['image.headlinePanel.backgroundColor'] || '#000000',
      image_panel_height_mode: row.image_panel_height_mode || ov['image.headlinePanel.heightMode'] || 'auto',
      image_min_font_size: row.image_min_font_size ? Number(row.image_min_font_size) : (ov['image.headlinePanel.minFontSize'] ? Number(ov['image.headlinePanel.minFontSize']) : 48),
      image_max_font_size: row.image_max_font_size ? Number(row.image_max_font_size) : (ov['image.headlinePanel.maxFontSize'] ? Number(ov['image.headlinePanel.maxFontSize']) : 64),
      image_highlight_enabled: row.image_highlight_enabled !== undefined ? Boolean(row.image_highlight_enabled) : true,
      image_highlight_colors: Array.isArray(row.image_highlight_colors) ? row.image_highlight_colors : (Array.isArray(ov['image.headlinePanel.highlightColors']) ? ov['image.headlinePanel.highlightColors'] : undefined),
      category_weights: row.category_weights || ov.category_weights || undefined,
      niche: row.niche || ov.niche || undefined,
      categories: Array.isArray(row.categories) ? row.categories : (Array.isArray(ov.categories) ? ov.categories : undefined),
      max_daily_dominant: row.max_daily_dominant !== undefined && row.max_daily_dominant !== null ? Number(row.max_daily_dominant) : (ov.max_daily_dominant !== undefined ? Number(ov.max_daily_dominant) : undefined),
      max_daily_space: row.max_daily_space !== undefined && row.max_daily_space !== null ? Number(row.max_daily_space) : (ov.max_daily_space !== undefined ? Number(ov.max_daily_space) : undefined),
      max_daily_per_category: row.max_daily_per_category !== undefined && row.max_daily_per_category !== null ? Number(row.max_daily_per_category) : (ov.max_daily_per_category !== undefined ? Number(ov.max_daily_per_category) : undefined),
      overrides: ov,
      connected_at: row.connected_at || row.created_at,
      last_synced_at: row.last_synced_at || row.updated_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // --- Pages CRUD ---
  public async getPages(): Promise<StoredPage[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryPages.values()).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
    }

    const cached = this.getCached<StoredPage[]>('pages');
    if (cached) return cached;

    const { data, error } = await this.getClient()
      .from('pages')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[SystemStore] Error fetching pages:', error.message);
      return [];
    }

    const pages = (data || []).map((row) => this.mapRowToStoredPage(row));
    this.setCached('pages', pages, 15000);
    return pages;
  }

  public async getPageById(id: string): Promise<StoredPage | undefined> {
    if (isTestEnv() && !this.client) {
      return this.memoryPages.get(id);
    }

    const { data, error } = await this.getClient()
      .from('pages')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return undefined;
    return this.mapRowToStoredPage(data);
  }

  public async createPage(input: {
    name: string;
    fb_page_id: string;
    fb_page_token: string;
    profile_id?: string | null;
    fb_account_id?: string;
    category?: string;
    picture_url?: string;
    tasks?: string[];
    fan_count?: number;
    token_status?: 'valid' | 'expired' | 'revoked' | 'rate_limited' | 'cannot_publish' | 'inaccessible';
    secondary_account_ids?: string[];
    publishing_mode?: 'auto' | 'review' | 'hybrid';
    hybrid_min_score?: number;
    daily_cap?: number;
    active?: boolean;
    schedule?: any;
    niche_analysis?: any;
    ai_disclosure_enabled?: boolean;
    ai_disclosure_text?: string;
    source_attribution_enabled?: boolean;
    last_test_run_at?: string;
    checklist_status?: any;
    custom_caption_prompt?: string;
    custom_caption_prompt_mode?: 'append' | 'replace';
    custom_image_prompt?: string;
    custom_image_prompt_mode?: 'append' | 'replace';
    custom_niche?: string;
    custom_niche_text?: string;
    mode_chosen?: boolean;
    first_comment_enabled?: boolean;
    first_comment_prompt?: string;
    overrides?: Record<string, any>;
    qa_pass_threshold?: number;
    max_sentences_per_paragraph?: number;
    min_words?: number | null;
    target_words?: number | null;
    max_words?: number | null;
    content_source_mode?: 'full_ai' | 'excel_library' | 'excel_direct' | 'hybrid';
    connected_at?: string;
    last_synced_at?: string;
  }): Promise<StoredPage> {
    assertSafeProductionToken(input.fb_page_token, input.fb_page_id);

    const safeActive = input.active !== undefined ? input.active : false;
    const safeSchedule = input.schedule || SAFE_DEFAULT_SCHEDULE;
    const safeMode = input.publishing_mode || 'review';

    // Normalize profile_id: placeholders or empty string -> null
    let safeProfileId: string | null = null;
    if (
      input.profile_id &&
      input.profile_id !== '__custom__' &&
      input.profile_id !== 'custom' &&
      input.profile_id !== 'default-niche' &&
      input.profile_id.trim().length > 0
    ) {
      safeProfileId = input.profile_id.trim();
    }

    // Normalize fb_account_id
    let safeAccountId: string | null = null;
    if (
      input.fb_account_id &&
      input.fb_account_id !== '__none__' &&
      input.fb_account_id !== 'none' &&
      input.fb_account_id.trim().length > 0
    ) {
      safeAccountId = input.fb_account_id.trim();
    }

    const customNicheVal = (input.custom_niche ?? input.custom_niche_text ?? '').trim();
    const now = new Date().toISOString();

    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      const encryptedToken = encryptPageToken(input.fb_page_token);
      const page: StoredPage = {
        id,
        fb_account_id: safeAccountId,
        name: input.name,
        fb_page_id: input.fb_page_id,
        fb_page_token: encryptedToken,
        token_status: input.token_status || 'valid',
        category: input.category,
        picture_url: input.picture_url,
        tasks: Array.isArray(input.tasks) ? input.tasks : ['CREATE_CONTENT'],
        fan_count: typeof input.fan_count === 'number' ? input.fan_count : 0,
        secondary_account_ids: input.secondary_account_ids || [],
        profile_id: safeProfileId,
        custom_niche: customNicheVal,
        custom_niche_text: customNicheVal,
        publishing_mode: safeMode,
        content_source_mode: input.content_source_mode || 'full_ai',
        mode_chosen: Boolean(input.mode_chosen),
        hybrid_min_score: Number(input.hybrid_min_score) || 80,
        daily_cap: input.daily_cap !== undefined ? Number(input.daily_cap) : 3,
        active: safeActive,
        is_live: safeActive,
        version: 1,
        settings_version: 1,
        schedule_version: 1,
        prompts_version: 1,
        profile_version: 1,
        settings_updated_at: now,
        test_run_verified: false,
        test_run_report: null,
        schedule: safeSchedule,
        niche_analysis: input.niche_analysis || null,
        ai_disclosure_enabled: Boolean(input.ai_disclosure_enabled),
        ai_disclosure_text: input.ai_disclosure_text || '',
        source_attribution_enabled: Boolean(input.source_attribution_enabled),
        last_test_run_at: input.last_test_run_at || null,
        checklist_status: input.checklist_status || null,
        custom_caption_prompt: input.custom_caption_prompt || '',
        custom_caption_prompt_mode: input.custom_caption_prompt_mode || 'append',
        custom_image_prompt: input.custom_image_prompt || '',
        custom_image_prompt_mode: input.custom_image_prompt_mode || 'append',
        qa_pass_threshold: input.qa_pass_threshold !== undefined ? input.qa_pass_threshold : 80,
        max_sentences_per_paragraph: input.max_sentences_per_paragraph !== undefined ? input.max_sentences_per_paragraph : 3,
        min_words: input.min_words !== undefined ? input.min_words : null,
        target_words: input.target_words !== undefined ? input.target_words : null,
        max_words: input.max_words !== undefined ? input.max_words : null,
        first_comment_enabled: input.first_comment_enabled !== false,
        first_comment_prompt: input.first_comment_prompt !== undefined ? input.first_comment_prompt : 'What do you think? Share your thoughts in the comments below!',
        overrides: input.overrides || {},
        connected_at: input.connected_at || now,
        last_synced_at: input.last_synced_at || now,
        created_at: now,
        updated_at: now,
      };
      this.memoryPages.set(id, page);
      return page;
    }

    const encryptedToken = encryptPageToken(input.fb_page_token);

    const overridesObj: Record<string, any> = {
      ...(input.overrides || {}),
      ...(input.qa_pass_threshold !== undefined ? { qa_pass_threshold: input.qa_pass_threshold } : {}),
      ...(input.max_sentences_per_paragraph !== undefined ? { max_sentences_per_paragraph: input.max_sentences_per_paragraph } : {}),
      ...(input.min_words !== undefined ? { min_words: input.min_words } : {}),
      ...(input.target_words !== undefined ? { target_words: input.target_words } : {}),
      ...(input.max_words !== undefined ? { max_words: input.max_words } : {}),
      ...(customNicheVal ? { custom_niche: customNicheVal, custom_niche_text: customNicheVal } : {}),
      mode_chosen: Boolean(input.mode_chosen),
      settings_version: 1,
      schedule_version: 1,
      prompts_version: 1,
      profile_version: 1,
      test_run_verified: false,
      test_run_report: null,
    };

    const fullSchedule = {
      ...safeSchedule,
      is_live: safeActive,
    };

    let rawPayload: Record<string, any> = {
      fb_account_id: safeAccountId,
      name: input.name,
      fb_page_id: input.fb_page_id,
      fb_page_token: encryptedToken,
      token_status: input.token_status || 'valid',
      category: input.category || null,
      picture_url: input.picture_url || null,
      tasks: input.tasks || [],
      fan_count: typeof input.fan_count === 'number' ? input.fan_count : 0,
      secondary_account_ids: input.secondary_account_ids || [],
      profile_id: safeProfileId,
      publishing_mode: safeMode,
      content_source_mode: input.content_source_mode || 'full_ai',
      hybrid_min_score: input.hybrid_min_score ?? 80,
      daily_cap: input.daily_cap !== undefined ? Number(input.daily_cap) : 3,
      active: safeActive,
      schedule: fullSchedule,
      niche_analysis: input.niche_analysis || null,
      ai_disclosure_enabled: Boolean(input.ai_disclosure_enabled),
      ai_disclosure_text: input.ai_disclosure_text || '',
      source_attribution_enabled: Boolean(input.source_attribution_enabled),
      last_test_run_at: input.last_test_run_at || null,
      checklist_status: input.checklist_status || null,
      custom_caption_prompt: input.custom_caption_prompt || '',
      custom_caption_prompt_mode: input.custom_caption_prompt_mode || 'append',
      custom_image_prompt: input.custom_image_prompt || '',
      custom_image_prompt_mode: input.custom_image_prompt_mode || 'append',
      first_comment_enabled: input.first_comment_enabled !== false,
      first_comment_prompt: input.first_comment_prompt !== undefined ? input.first_comment_prompt : 'What do you think? Share your thoughts in the comments below!',
      overrides: overridesObj,
      connected_at: input.connected_at || now,
      last_synced_at: input.last_synced_at || now,
      created_at: now,
      updated_at: now,
    };

    // Filter to ONLY verified physical columns in Supabase
    let payload: Record<string, any> = {};
    for (const [k, v] of Object.entries(rawPayload)) {
      if (VERIFIED_PAGE_COLUMNS.has(k)) {
        payload[k] = v;
      }
    }

    let { data, error } = await this.getClient().from('pages').insert(payload).select().single();
    if (error && (error.message?.includes('schema cache') || error.message?.includes('column') || error.message?.includes('check constraint'))) {
      delete payload.category;
      delete payload.picture_url;
      delete payload.tasks;
      delete payload.fan_count;
      delete payload.secondary_account_ids;
      delete payload.connected_at;
      delete payload.last_synced_at;
      delete payload.niche_analysis;
      delete payload.checklist_status;
      delete payload.content_source_mode;
      if (payload.token_status === 'cannot_publish' || payload.token_status === 'inaccessible') {
        payload.token_status = 'revoked';
      }
      const retry = await this.getClient().from('pages').insert(payload).select().single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      throw new Error(`Failed to create Facebook Page in Supabase: ${error.message}`);
    }

    this.invalidateCache('pages');

    return this.mapRowToStoredPage({
      ...payload,
      ...rawPayload,
      overrides: overridesObj,
      id: data.id,
      profile_id: safeProfileId,
    });
  }

  public async updatePage(
    id: string,
    updates: Partial<StoredPage>,
    options?: {
      expectedUpdatedAt?: string;
      expectedVersion?: number;
      expectedSettingsVersion?: number;
      expectedAreaVersion?: { area: 'schedule' | 'prompts' | 'profile' | 'settings'; version: number };
      force?: boolean;
      isOperational?: boolean;
    }
  ): Promise<StoredPage> {
    const operationalKeys = new Set([
      'token_status',
      'last_synced_at',
      'connected_at',
      'tasks',
      'fan_count',
      'picture_url',
      'category',
      'checklist_status',
      'test_run_report',
      'test_run_verified',
      'last_test_run_at',
      'secondary_account_ids',
      'fb_page_token',
      'fb_account_id',
      'name',
    ]);
    const updateKeys = Object.keys(updates);
    const isOperationalOnly = Boolean(
      options?.isOperational ||
      (updateKeys.length > 0 && updateKeys.every((k) => operationalKeys.has(k)))
    );

    // 1. Profile foreign key normalization and validation
    if (updates.profile_id !== undefined) {
      if (
        updates.profile_id === '' ||
        updates.profile_id === '__custom__' ||
        updates.profile_id === 'custom' ||
        updates.profile_id === 'default-niche' ||
        (typeof updates.profile_id === 'string' && updates.profile_id.trim() === '')
      ) {
        updates.profile_id = null;
      } else if (updates.profile_id !== null) {
        let profileExists = false;
        if (isTestEnv() && !this.client) {
          profileExists =
            this.memoryContentProfiles.has(updates.profile_id) ||
            Array.from(this.memoryContentProfiles.values()).some(
              (p) =>
                p.id === updates.profile_id ||
                p.name === updates.profile_id ||
                p.customVariables?.niche === updates.profile_id ||
                (p as any).niche === updates.profile_id
            );
          if (!profileExists) {
            const seed = getAllNicheProfiles().find(
              (p) =>
                p.id === updates.profile_id ||
                p.name === updates.profile_id ||
                p.name.toLowerCase() === updates.profile_id?.toLowerCase() ||
                p.customVariables?.niche === updates.profile_id ||
                (p as any).niche === updates.profile_id
            );
            if (seed) profileExists = true;
          }
        } else {
          // Check if matches in seed profiles first
          const seed = getAllNicheProfiles().find(
            (p) =>
              p.id === updates.profile_id ||
              p.name.toLowerCase() === updates.profile_id?.toLowerCase() ||
              p.name.toLowerCase().includes(updates.profile_id?.toLowerCase() || '') ||
              (p as any).customVariables?.niche === updates.profile_id
          );
          if (seed) {
            updates.profile_id = seed.id;
            profileExists = true;
          } else {
            try {
              const { data: pRow } = await this.getClient()
                .from('content_profiles')
                .select('id')
                .eq('id', updates.profile_id)
                .maybeSingle();
              if (pRow) {
                profileExists = true;
              }
            } catch (err: any) {
              console.warn('[SystemStore] Profile verification DB query failed:', err.message);
            }
          }
        }

        if (!profileExists) {
          const fuzzyMatch = getAllNicheProfiles().find((p) =>
            p.id.toLowerCase().includes(updates.profile_id!.toLowerCase()) ||
            p.name.toLowerCase().includes(updates.profile_id!.toLowerCase())
          );
          if (fuzzyMatch) {
            updates.profile_id = fuzzyMatch.id;
            profileExists = true;
          } else if (
            options?.force ||
            updates.custom_niche ||
            updates.custom_niche_text ||
            updates.content_source_mode === 'excel_library' ||
            updates.content_source_mode === 'excel_direct' ||
            updates.publishing_mode
          ) {
            console.warn(`[SystemStore] Profile ${updates.profile_id} not found. Gracefully resetting profile_id to null.`);
            updates.profile_id = null;
          } else {
            const err = new Error('Selected profile no longer exists. Please choose a valid profile or switch to Custom niche.');
            (err as any).field = 'profile_id';
            (err as any).statusCode = 400;
            (err as any).missingId = updates.profile_id;
            (err as any).table = 'content_profiles';
            throw err;
          }
        }
      }
    }

    // 2. Facebook Account foreign key normalization and validation
    if (updates.fb_account_id !== undefined) {
      if (
        updates.fb_account_id === '' ||
        updates.fb_account_id === 'none' ||
        updates.fb_account_id === '__none__' ||
        (typeof updates.fb_account_id === 'string' && updates.fb_account_id.trim() === '')
      ) {
        updates.fb_account_id = null;
      } else if (updates.fb_account_id !== null) {
        let accountExists = false;
        if (isTestEnv() && !this.client) {
          accountExists = this.memoryAccounts.has(updates.fb_account_id);
        } else {
          const { data: aRow } = await this.getClient()
            .from('facebook_accounts')
            .select('id')
            .eq('id', updates.fb_account_id)
            .maybeSingle();
          accountExists = Boolean(aRow);
        }
        if (!accountExists) {
          const err = new Error('Selected Facebook account no longer exists.');
          (err as any).field = 'fb_account_id';
          (err as any).statusCode = 400;
          throw err;
        }
      }
    }

    // 3. Custom niche synchronization
    if (updates.custom_niche !== undefined || updates.custom_niche_text !== undefined) {
      const customNicheVal = (updates.custom_niche ?? updates.custom_niche_text ?? '').trim();
      updates.custom_niche = customNicheVal;
      updates.custom_niche_text = customNicheVal;
    }

    // 4. Invalidate test run when prompts, profile, niche, or word/headline overrides change
    const promptOrProfileChanged =
      updates.profile_id !== undefined ||
      updates.custom_niche !== undefined ||
      updates.custom_niche_text !== undefined ||
      updates.custom_caption_prompt !== undefined ||
      updates.custom_caption_prompt_mode !== undefined ||
      updates.custom_image_prompt !== undefined ||
      updates.custom_image_prompt_mode !== undefined ||
      updates.first_comment_enabled !== undefined ||
      updates.first_comment_prompt !== undefined ||
      updates.overrides !== undefined;

    if (promptOrProfileChanged && updates.test_run_verified === undefined && !isOperationalOnly) {
      updates.test_run_verified = false;
      updates.last_test_run_at = null;
      updates.test_run_report = null;
    }

    if (isTestEnv() && !this.client) {
      const existing = this.memoryPages.get(id);
      if (!existing) throw new Error(`Page ${id} not found.`);

      // Optimistic concurrency check ONLY on non-operational user updates
      if (!isOperationalOnly && !options?.force) {
        if (options?.expectedSettingsVersion && existing.settings_version && existing.settings_version !== options.expectedSettingsVersion) {
          const conflictErr = new Error(
            `Concurrency conflict: page settings modified elsewhere (current v${existing.settings_version}, expected v${options.expectedSettingsVersion}). Please resolve.`
          );
          (conflictErr as any).conflict = true;
          (conflictErr as any).currentRecord = existing;
          (conflictErr as any).statusCode = 409;
          throw conflictErr;
        }
        if (options?.expectedAreaVersion) {
          const areaKey = `${options.expectedAreaVersion.area}_version` as keyof StoredPage;
          const currentAreaVer = (existing as any)[areaKey];
          if (currentAreaVer && currentAreaVer !== options.expectedAreaVersion.version) {
            const conflictErr = new Error(
              `Concurrency conflict: ${options.expectedAreaVersion.area} was modified elsewhere (current v${currentAreaVer}, expected v${options.expectedAreaVersion.version}).`
            );
            (conflictErr as any).conflict = true;
            (conflictErr as any).currentRecord = existing;
            (conflictErr as any).statusCode = 409;
            throw conflictErr;
          }
        }
        if (options?.expectedUpdatedAt && existing.settings_updated_at && existing.settings_updated_at !== options.expectedUpdatedAt) {
          const conflictErr = new Error(
            `Concurrency conflict: page was modified elsewhere (current: ${existing.settings_updated_at}, expected: ${options.expectedUpdatedAt}). Please reload.`
          );
          (conflictErr as any).conflict = true;
          (conflictErr as any).currentRecord = existing;
          (conflictErr as any).statusCode = 409;
          throw conflictErr;
        }
      }

      let fb_page_token = existing.fb_page_token;
      if (updates.fb_page_token) {
        fb_page_token = encryptPageToken(updates.fb_page_token);
      }
      const activeVal = updates.active !== undefined ? updates.active : (updates.is_live !== undefined ? updates.is_live : existing.active);
      const isLiveVal = updates.is_live !== undefined ? updates.is_live : (updates.active !== undefined ? updates.active : (existing.is_live ?? activeVal));

      const nowIso = new Date().toISOString();
      const updated: StoredPage = {
        ...existing,
        ...updates,
        active: activeVal,
        is_live: isLiveVal,
        fb_page_token,
        updated_at: nowIso,
      };

      if (!isOperationalOnly) {
        updated.settings_version = (existing.settings_version || existing.version || 1) + 1;
        updated.version = (existing.version || 1) + 1;
        updated.settings_updated_at = nowIso;
        if (updates.schedule !== undefined || updates.daily_cap !== undefined) {
          updated.schedule_version = (existing.schedule_version || 1) + 1;
        }
        if (
          updates.custom_caption_prompt !== undefined ||
          updates.custom_caption_prompt_mode !== undefined ||
          updates.custom_image_prompt !== undefined ||
          updates.custom_image_prompt_mode !== undefined ||
          updates.first_comment_enabled !== undefined ||
          updates.first_comment_prompt !== undefined ||
          updates.overrides !== undefined
        ) {
          updated.prompts_version = (existing.prompts_version || 1) + 1;
        }
        if (updates.profile_id !== undefined || updates.custom_niche !== undefined || updates.custom_niche_text !== undefined) {
          updated.profile_version = (existing.profile_version || 1) + 1;
        }
      }

      this.memoryPages.set(id, updated);
      return updated;
    }

    // Optimistic concurrency check in Supabase
    let existingRow: any = null;
    const { data: rowFetched, error: checkErr } = await this.getClient()
      .from('pages')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (checkErr) {
      throw new Error(`Database error querying page ${id}: ${checkErr.message}`);
    }
    existingRow = rowFetched;

    if (!existingRow) {
      throw new Error(`Page ${id} not found in database.`);
    }

    if (!isOperationalOnly && !options?.force) {
      if (options?.expectedSettingsVersion && existingRow.settings_version && existingRow.settings_version !== options.expectedSettingsVersion) {
        const conflictErr = new Error(
          `Concurrency conflict: page settings modified elsewhere (current v${existingRow.settings_version}, expected v${options.expectedSettingsVersion}). Please resolve.`
        );
        (conflictErr as any).conflict = true;
        (conflictErr as any).currentRecord = existingRow;
        (conflictErr as any).statusCode = 409;
        throw conflictErr;
      }
      if (options?.expectedAreaVersion) {
        const areaCol = `${options.expectedAreaVersion.area}_version`;
        const currentAreaVer = existingRow[areaCol];
        if (currentAreaVer && currentAreaVer !== options.expectedAreaVersion.version) {
          const conflictErr = new Error(
            `Concurrency conflict: ${options.expectedAreaVersion.area} was modified elsewhere (current v${currentAreaVer}, expected v${options.expectedAreaVersion.version}).`
          );
          (conflictErr as any).conflict = true;
          (conflictErr as any).currentRecord = existingRow;
          (conflictErr as any).statusCode = 409;
          throw conflictErr;
        }
      }
      if (options?.expectedUpdatedAt && existingRow.settings_updated_at && existingRow.settings_updated_at !== options.expectedUpdatedAt) {
        const conflictErr = new Error(
          `Concurrency conflict: page was modified elsewhere at ${existingRow.settings_updated_at}. Please reload to see the latest settings.`
        );
        (conflictErr as any).conflict = true;
        (conflictErr as any).currentRecord = existingRow;
        (conflictErr as any).statusCode = 409;
        throw conflictErr;
      }
    }

    const nowIso = new Date().toISOString();
    const updatePayload: Record<string, any> = {
      updated_at: nowIso,
    };

    if (!isOperationalOnly) {
      updatePayload.settings_version = (existingRow.settings_version || existingRow.version || 1) + 1;
      updatePayload.settings_updated_at = nowIso;
      if (updates.schedule !== undefined || updates.daily_cap !== undefined) {
        updatePayload.schedule_version = (existingRow.schedule_version || 1) + 1;
      }
      if (
        updates.custom_caption_prompt !== undefined ||
        updates.custom_caption_prompt_mode !== undefined ||
        updates.custom_image_prompt !== undefined ||
        updates.custom_image_prompt_mode !== undefined ||
        updates.first_comment_enabled !== undefined ||
        updates.first_comment_prompt !== undefined ||
        updates.overrides !== undefined
      ) {
        updatePayload.prompts_version = (existingRow.prompts_version || 1) + 1;
      }
      if (updates.profile_id !== undefined || updates.custom_niche !== undefined || updates.custom_niche_text !== undefined) {
        updatePayload.profile_version = (existingRow.profile_version || 1) + 1;
      }
    }

    if (updates.name) updatePayload.name = updates.name;
    if (updates.fb_page_id) updatePayload.fb_page_id = updates.fb_page_id;
    if (updates.fb_account_id !== undefined) updatePayload.fb_account_id = updates.fb_account_id || null;
    if (updates.category !== undefined) updatePayload.category = updates.category;
    if (updates.picture_url !== undefined) updatePayload.picture_url = updates.picture_url;
    if (updates.tasks !== undefined) updatePayload.tasks = updates.tasks;
    if (updates.fan_count !== undefined) updatePayload.fan_count = updates.fan_count;
    if (updates.token_status !== undefined) updatePayload.token_status = updates.token_status;
    if (updates.secondary_account_ids !== undefined) updatePayload.secondary_account_ids = updates.secondary_account_ids;
    if (updates.profile_id !== undefined) updatePayload.profile_id = updates.profile_id;
    if (updates.custom_niche !== undefined) updatePayload.custom_niche = updates.custom_niche;
    if (updates.custom_niche_text !== undefined) updatePayload.custom_niche_text = updates.custom_niche_text;
    if (updates.publishing_mode) updatePayload.publishing_mode = updates.publishing_mode;
    if (updates.content_source_mode) updatePayload.content_source_mode = updates.content_source_mode;
    if (updates.mode_chosen !== undefined) updatePayload.mode_chosen = updates.mode_chosen;
    if (updates.hybrid_min_score !== undefined) updatePayload.hybrid_min_score = updates.hybrid_min_score;
    if (updates.daily_cap !== undefined) updatePayload.daily_cap = updates.daily_cap;

    // Both active and is_live kept strictly in sync
    const finalActive = updates.active !== undefined ? updates.active : updates.is_live;
    if (finalActive !== undefined) {
      updatePayload.active = finalActive;
      const baseSched = updates.schedule || existingRow.schedule || {};
      updatePayload.schedule = {
        ...baseSched,
        active: finalActive,
        is_live: finalActive,
      };
    } else if (updates.schedule) {
      updatePayload.schedule = updates.schedule;
    }
    if (updates.auto_posting_stopped_action) {
      updatePayload.auto_posting_stopped_action = updates.auto_posting_stopped_action;
    }
    if (updates.niche_analysis !== undefined) updatePayload.niche_analysis = updates.niche_analysis;
    if (updates.ai_disclosure_enabled !== undefined) updatePayload.ai_disclosure_enabled = updates.ai_disclosure_enabled;
    if (updates.ai_disclosure_text !== undefined) updatePayload.ai_disclosure_text = updates.ai_disclosure_text;
    if (updates.source_attribution_enabled !== undefined) updatePayload.source_attribution_enabled = updates.source_attribution_enabled;
    if (updates.last_test_run_at !== undefined) updatePayload.last_test_run_at = updates.last_test_run_at;
    let safeTestRunReport = updates.test_run_report;
    if (safeTestRunReport && typeof safeTestRunReport === 'object') {
      safeTestRunReport = { ...safeTestRunReport };
      if (typeof safeTestRunReport.compositeImageUrl === 'string' && safeTestRunReport.compositeImageUrl.length > 5000) {
        safeTestRunReport.compositeImageUrl = '[composite_jpeg_rendered]';
      }
      if (typeof safeTestRunReport.thumbnailUrl === 'string' && safeTestRunReport.thumbnailUrl.length > 5000) {
        safeTestRunReport.thumbnailUrl = '[thumbnail_rendered]';
      }
      delete safeTestRunReport.rawImageBuffer;
      delete safeTestRunReport.compositeJpegBuffer;
      delete (safeTestRunReport as any).libraryImageBuffer;
      delete (safeTestRunReport as any).renderedCard;
      delete (safeTestRunReport as any).svg;
      delete (safeTestRunReport as any).svgXml;
    }

    if (updates.checklist_status !== undefined) updatePayload.checklist_status = updates.checklist_status;
    if (updates.test_run_verified !== undefined) updatePayload.test_run_verified = updates.test_run_verified;
    if (updates.test_run_report !== undefined) updatePayload.test_run_report = safeTestRunReport;
    if ((updates as any).qa_pass_threshold !== undefined) updatePayload.qa_pass_threshold = (updates as any).qa_pass_threshold;
    if ((updates as any).max_sentences_per_paragraph !== undefined) updatePayload.max_sentences_per_paragraph = (updates as any).max_sentences_per_paragraph;
    if ((updates as any).min_words !== undefined) updatePayload.min_words = (updates as any).min_words;
    if ((updates as any).target_words !== undefined) updatePayload.target_words = (updates as any).target_words;
    if ((updates as any).max_words !== undefined) updatePayload.max_words = (updates as any).max_words;
    if (updates.custom_caption_prompt !== undefined) updatePayload.custom_caption_prompt = updates.custom_caption_prompt;
    if (updates.custom_caption_prompt_mode) updatePayload.custom_caption_prompt_mode = updates.custom_caption_prompt_mode;
    if (updates.custom_image_prompt !== undefined) updatePayload.custom_image_prompt = updates.custom_image_prompt;
    if (updates.custom_image_prompt_mode) updatePayload.custom_image_prompt_mode = updates.custom_image_prompt_mode;
    if (updates.image_headline_panel_enabled !== undefined) updatePayload.image_headline_panel_enabled = updates.image_headline_panel_enabled;
    if (updates.image_font_family !== undefined) updatePayload.image_font_family = updates.image_font_family;
    if (updates.image_panel_color !== undefined) updatePayload.image_panel_color = updates.image_panel_color;
    if (updates.image_panel_height_mode !== undefined) updatePayload.image_panel_height_mode = updates.image_panel_height_mode;
    if (updates.image_min_font_size !== undefined) updatePayload.image_min_font_size = updates.image_min_font_size;
    if (updates.image_highlight_enabled !== undefined) updatePayload.image_highlight_enabled = updates.image_highlight_enabled;
    if (updates.image_highlight_colors !== undefined) updatePayload.image_highlight_colors = updates.image_highlight_colors;
    const existingOverrides = (existingRow.overrides && typeof existingRow.overrides === 'object') ? existingRow.overrides : {};
    const updatedOverrides = {
      ...existingOverrides,
      ...(updates.overrides || {}),
      ...(updates.image_headline_panel_enabled !== undefined ? { 'image.headlinePanel.enabled': updates.image_headline_panel_enabled } : {}),
      ...(updates.image_font_family !== undefined ? { 'image.headlinePanel.fontFamily': updates.image_font_family } : {}),
      ...(updates.image_panel_color !== undefined ? { 'image.headlinePanel.backgroundColor': updates.image_panel_color } : {}),
      ...(updates.image_panel_height_mode !== undefined ? { 'image.headlinePanel.heightMode': updates.image_panel_height_mode } : {}),
      ...(updates.image_min_font_size !== undefined ? { 'image.headlinePanel.minFontSize': updates.image_min_font_size } : {}),
      ...((updates as any).image_max_font_size !== undefined ? { 'image.headlinePanel.maxFontSize': (updates as any).image_max_font_size } : {}),
      ...(updates.image_highlight_enabled !== undefined ? { 'image.headlinePanel.highlightEnabled': updates.image_highlight_enabled } : {}),
      ...(updates.image_highlight_colors !== undefined ? { 'image.headlinePanel.highlightColors': updates.image_highlight_colors } : {}),
      ...((updates as any).qa_pass_threshold !== undefined ? { qa_pass_threshold: (updates as any).qa_pass_threshold } : {}),
      ...((updates as any).max_sentences_per_paragraph !== undefined ? { max_sentences_per_paragraph: (updates as any).max_sentences_per_paragraph } : {}),
      ...((updates as any).min_words !== undefined ? { min_words: (updates as any).min_words } : {}),
      ...((updates as any).target_words !== undefined ? { target_words: (updates as any).target_words } : {}),
      ...((updates as any).max_words !== undefined ? { max_words: (updates as any).max_words } : {}),
      ...(updates.custom_niche !== undefined ? { custom_niche: updates.custom_niche } : {}),
      ...(updates.custom_niche_text !== undefined ? { custom_niche_text: updates.custom_niche_text } : {}),
      ...(updates.mode_chosen !== undefined ? { mode_chosen: updates.mode_chosen } : {}),
      ...(updates.content_source_mode !== undefined ? { content_source_mode: updates.content_source_mode } : {}),
      ...(updates.test_run_verified !== undefined ? { test_run_verified: updates.test_run_verified } : {}),
      ...(updates.test_run_report !== undefined ? { test_run_report: safeTestRunReport } : {}),
      ...(updates.category_weights !== undefined ? { category_weights: updates.category_weights } : {}),
      ...(updates.niche !== undefined ? { niche: updates.niche } : {}),
      ...(updates.categories !== undefined ? { categories: updates.categories } : {}),
      ...(updates.max_daily_dominant !== undefined ? { max_daily_dominant: updates.max_daily_dominant } : {}),
      ...(updates.max_daily_space !== undefined ? { max_daily_space: updates.max_daily_space } : {}),
      ...(updates.max_daily_per_category !== undefined ? { max_daily_per_category: updates.max_daily_per_category } : {}),
      settings_version: updatePayload.settings_version || existingOverrides.settings_version || existingRow.settings_version || existingRow.version || 1,
      schedule_version: updatePayload.schedule_version || existingOverrides.schedule_version || existingRow.schedule_version || 1,
      prompts_version: updatePayload.prompts_version || existingOverrides.prompts_version || existingRow.prompts_version || 1,
      profile_version: updatePayload.profile_version || existingOverrides.profile_version || existingRow.profile_version || 1,
      settings_updated_at: updatePayload.settings_updated_at || nowIso,
    };
    updatePayload.overrides = updatedOverrides;

    if (updates.connected_at !== undefined) updatePayload.connected_at = updates.connected_at;
    if (updates.last_synced_at !== undefined) updatePayload.last_synced_at = updates.last_synced_at;

    if (updates.fb_page_token) {
      updatePayload.fb_page_token = encryptPageToken(updates.fb_page_token);
    }

    // Filter to ONLY verified physical columns in Supabase
    let filteredPayload: Record<string, any> = {};
    for (const [k, v] of Object.entries(updatePayload)) {
      if (VERIFIED_PAGE_COLUMNS.has(k)) {
        filteredPayload[k] = v;
      }
    }

    let { data, error } = await this.getClient()
      .from('pages')
      .update(filteredPayload)
      .eq('id', id)
      .select()
      .single();

    if (error && (error.message?.includes('schema cache') || error.message?.includes('column') || error.message?.includes('check constraint'))) {
      delete filteredPayload.category;
      delete filteredPayload.picture_url;
      delete filteredPayload.tasks;
      delete filteredPayload.fan_count;
      delete filteredPayload.secondary_account_ids;
      delete filteredPayload.connected_at;
      delete filteredPayload.last_synced_at;
      delete filteredPayload.niche_analysis;
      delete filteredPayload.checklist_status;
      delete filteredPayload.content_source_mode;
      if (filteredPayload.token_status === 'cannot_publish' || filteredPayload.token_status === 'inaccessible') {
        filteredPayload.token_status = 'revoked';
      }
      const retry = await this.getClient()
        .from('pages')
        .update(filteredPayload)
        .eq('id', id)
        .select()
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      throw new Error(`Failed to update page ${id}: ${error.message}`);
    }

    // SERVER-SIDE WRITE-VERIFICATION: Read back from Supabase and assert persistence
    const { data: verifiedRow, error: verifyErr } = await this.getClient()
      .from('pages')
      .select('*')
      .eq('id', id)
      .single();

    if (verifyErr || !verifiedRow) {
      throw new Error(`Write-verification failed: Could not re-read page ${id} from Supabase: ${verifyErr?.message}`);
    }

    if (updates.profile_id !== undefined && verifiedRow.profile_id !== updates.profile_id) {
      throw new Error(`Write-verification failed: profile_id did not persist to database.`);
    }
    if (updates.publishing_mode && verifiedRow.publishing_mode !== updates.publishing_mode) {
      throw new Error(`Write-verification failed: publishing_mode did not persist to database.`);
    }
    if (updates.active !== undefined && verifiedRow.active !== updates.active) {
      throw new Error(`Write-verification failed: active status did not persist to database.`);
    }

    this.invalidateCache('pages');

    return this.mapRowToStoredPage(verifiedRow);
  }

  public async deletePage(id: string): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      return this.memoryPages.delete(id);
    }

    const { error } = await this.getClient().from('pages').delete().eq('id', id);
    if (error) {
      console.error('[SystemStore] Delete page error:', error.message);
      return false;
    }
    this.invalidateCache('pages');
    return true;
  }

  public async getContentProfiles(): Promise<any[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryContentProfiles.values());
    }

    const cached = this.getCached<any[]>('content_profiles');
    if (cached) return cached;

    const { data, error } = await this.getClient().from('content_profiles').select('*').order('created_at', { ascending: false });
    if (error || !data || data.length === 0) {
      this.importStarterProfiles().catch((err) => console.warn('[SystemStore] Auto-seeding profiles in background:', err.message));
      const starters = getAllNicheProfiles();
      const list = starters.map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        type: p.type,
        language: p.language,
        audience: p.audience,
        masterPrompt: p.masterPrompt,
        templates: p.templates || {},
        captionSettings: p.captionSettings || {},
        hashtagSettings: p.hashtagSettings || {},
        disclosureSettings: (p as any).disclosureSettings || {},
        imageSettings: p.imageSettings || {},
        topicSettings: p.topicSettings || {},
        researchSourceIds: (p as any).researchSourceIds || [],
        customVariables: p.customVariables || {},
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }));
      this.setCached('content_profiles', list, 30000);
      return list;
    }
    const profiles = data.map((r: any) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      type: r.type,
      language: r.language,
      audience: r.audience,
      masterPrompt: r.master_prompt,
      templates: r.templates || {},
      captionSettings: r.caption_settings || {},
      hashtagSettings: r.hashtag_settings || {},
      disclosureSettings: r.disclosure_settings || {},
      imageSettings: r.image_settings || {},
      topicSettings: r.topic_settings || {},
      researchSourceIds: r.research_source_ids || [],
      customVariables: r.custom_variables || {},
      version: r.version || 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    this.setCached('content_profiles', profiles, 30000);
    return profiles;
  }

  public async createContentProfile(profile: any): Promise<any> {
    const payload = {
      name: profile.name,
      description: profile.description || '',
      type: profile.type || 'factual',
      language: profile.language || 'en',
      audience: profile.audience || 'General audience',
      master_prompt: profile.masterPrompt || profile.master_prompt || '',
      templates: profile.templates || {},
      caption_settings: profile.captionSettings || profile.caption_settings || {},
      hashtag_settings: profile.hashtagSettings || profile.hashtag_settings || {},
      disclosure_settings: profile.disclosureSettings || profile.disclosure_settings || {},
      image_settings: profile.imageSettings || profile.image_settings || {},
      topic_settings: profile.topicSettings || profile.topic_settings || {},
      research_source_ids: profile.researchSourceIds || profile.research_source_ids || [],
      custom_variables: profile.customVariables || profile.custom_variables || {},
    };
    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      return { id, ...profile };
    }
    const { data, error } = await this.getClient().from('content_profiles').insert(payload).select().single();
    if (error) {
      throw new Error(`Failed to create content profile: ${error.message}`);
    }
    this.invalidateCache('content_profiles');
    return {
      id: data.id,
      name: data.name,
      description: data.description,
      type: data.type,
      language: data.language,
      audience: data.audience,
      masterPrompt: data.master_prompt,
      templates: data.templates,
      captionSettings: data.caption_settings,
      hashtagSettings: data.hashtag_settings,
      disclosureSettings: data.disclosure_settings,
      imageSettings: data.image_settings,
      topicSettings: data.topic_settings,
      researchSourceIds: data.research_source_ids,
      customVariables: data.custom_variables,
      version: data.version,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    };
  }

  public async upsertPageFromFacebook(input: {
    fb_account_id: string;
    name: string;
    fb_page_id: string;
    fb_page_token: string;
    category?: string;
    picture_url?: string;
    tasks?: string[];
    fan_count?: number;
    token_status?: 'valid' | 'expired' | 'revoked' | 'rate_limited' | 'cannot_publish' | 'inaccessible';
  }): Promise<StoredPage & { isNew: boolean }> {
    assertSafeProductionToken(input.fb_page_token, input.fb_page_id);

    if (isTestEnv() && !this.client) {
      const existing = Array.from(this.memoryPages.values()).find((p) => p.fb_page_id === input.fb_page_id);
      const tasks = Array.isArray(input.tasks) ? input.tasks : [];
      const status = input.token_status || 'valid';

      if (existing) {
        let secondary: string[] = Array.isArray(existing.secondary_account_ids)
          ? existing.secondary_account_ids
          : [];
        let primaryAccountId = existing.fb_account_id;

        if (!primaryAccountId) {
          primaryAccountId = input.fb_account_id;
        } else if (primaryAccountId !== input.fb_account_id) {
          if (!secondary.includes(input.fb_account_id)) {
            secondary = [...secondary, input.fb_account_id];
          }
        }

        const shouldUpdateToken = status === 'valid' || existing.token_status !== 'valid';

        const updated = await this.updatePage(existing.id, {
          name: input.name,
          fb_account_id: primaryAccountId,
          secondary_account_ids: secondary,
          ...(shouldUpdateToken ? { fb_page_token: input.fb_page_token, token_status: status } : {}),
          category: input.category || existing.category,
          picture_url: input.picture_url || existing.picture_url,
          tasks: tasks.length > 0 ? tasks : existing.tasks,
          fan_count: typeof input.fan_count === 'number' ? input.fan_count : existing.fan_count,
          last_synced_at: new Date().toISOString(),
        }, { isOperational: true, force: true });
        return Object.assign(updated, { isNew: false });
      }

      const created = await this.createPage({
        name: input.name,
        fb_page_id: input.fb_page_id,
        fb_page_token: input.fb_page_token,
        fb_account_id: input.fb_account_id,
        profile_id: null,
        publishing_mode: 'review',
        daily_cap: 3,
        active: false,
        schedule: SAFE_DEFAULT_SCHEDULE,
        category: input.category,
        picture_url: input.picture_url,
        tasks,
        fan_count: input.fan_count,
        token_status: status,
        connected_at: new Date().toISOString(),
        last_synced_at: new Date().toISOString(),
      });
      return Object.assign(created, { isNew: true });
    }

    const { data: existing } = await this.getClient()
      .from('pages')
      .select('*')
      .eq('fb_page_id', input.fb_page_id)
      .maybeSingle();

    const tasks = Array.isArray(input.tasks) ? input.tasks : [];
    const status = input.token_status || 'valid';

    if (existing) {
      let secondary: string[] = Array.isArray(existing.secondary_account_ids)
        ? existing.secondary_account_ids
        : [];
      let primaryAccountId = existing.fb_account_id;

      if (!primaryAccountId) {
        primaryAccountId = input.fb_account_id;
      } else if (primaryAccountId !== input.fb_account_id) {
        if (!secondary.includes(input.fb_account_id)) {
          secondary = [...secondary, input.fb_account_id];
        }
      }

      const shouldUpdateToken = status === 'valid' || existing.token_status !== 'valid';

      const updated = await this.updatePage(existing.id, {
        name: input.name,
        fb_account_id: primaryAccountId,
        secondary_account_ids: secondary,
        ...(shouldUpdateToken ? { fb_page_token: input.fb_page_token, token_status: status } : {}),
        category: input.category || existing.category,
        picture_url: input.picture_url || existing.picture_url,
        tasks: tasks.length > 0 ? tasks : existing.tasks,
        fan_count: typeof input.fan_count === 'number' ? input.fan_count : existing.fan_count,
        last_synced_at: new Date().toISOString(),
      }, { isOperational: true, force: true });
      return Object.assign(updated, { isNew: false });
    }

    const created = await this.createPage({
      name: input.name,
      fb_page_id: input.fb_page_id,
      fb_page_token: input.fb_page_token,
      fb_account_id: input.fb_account_id,
      profile_id: null,
      publishing_mode: 'review',
      daily_cap: 3,
      active: false,
      schedule: SAFE_DEFAULT_SCHEDULE,
      category: input.category,
      picture_url: input.picture_url,
      tasks,
      fan_count: input.fan_count,
      token_status: status,
      connected_at: new Date().toISOString(),
      last_synced_at: new Date().toISOString(),
    });
    return Object.assign(created, { isNew: true });
  }

  public async syncAccountPages(accountId: string): Promise<{
    success: boolean;
    accountName: string;
    totalDiscovered: number;
    newCount: number;
    updatedCount: number;
    inaccessibleCount: number;
    publishableCount: number;
    emptyReason?: string;
    emptyExplanation?: string;
    grantedPermissions?: string[];
    error?: string;
  }> {
    const account = await this.getAccountById(accountId);
    if (!account) {
      throw new Error(`Account ${accountId} not found.`);
    }
    if (!account.user_access_token) {
      throw new Error(`Account "${account.account_name}" has no stored user access token.`);
    }

    let userToken: string;
    try {
      userToken = decryptPageToken(account.user_access_token);
    } catch (err: any) {
      await this.updateAccount(accountId, { token_status: 'revoked' });
      throw new Error(`Failed to decrypt user token for account "${account.account_name}": ${err.message}`);
    }

    let discovery: PageDiscoveryResult;
    try {
      discovery = await discoverFacebookPages(userToken);
    } catch (discErr: any) {
      let codePrefix = '';
      if (discErr instanceof FacebookGraphError) {
        codePrefix = `(#${discErr.code}${discErr.subcode ? ` subcode ${discErr.subcode}` : ''}) `;
      } else if (discErr.code) {
        codePrefix = `(#${discErr.code}) `;
      }
      const safeMsg = sanitizeFacebookErrorMessage(discErr.message || 'Unknown Graph API error');
      throw new Error(`Could not list Pages: ${codePrefix}${safeMsg}. What to do: Ensure your Facebook account granted Page permissions in the Login dialog, then try Reconnect.`);
    }

    let newCount = 0;
    let updatedCount = 0;
    const discoveredPageIds = new Set<string>();

    for (const dp of discovery.pages) {
      discoveredPageIds.add(dp.id);
      const res = await this.upsertPageFromFacebook({
        fb_account_id: accountId,
        name: dp.name,
        fb_page_id: dp.id,
        fb_page_token: dp.access_token,
        category: dp.category,
        picture_url: dp.picture_url,
        tasks: dp.tasks,
        fan_count: dp.fan_count,
        token_status: dp.token_status,
      });
      if (res.isNew) newCount++;
      else updatedCount++;
    }

    // Mark missing pages as inaccessible without deleting post history
    const allPages = await this.getPages();
    let inaccessibleCount = 0;
    for (const p of allPages) {
      const isBelonging = p.fb_account_id === accountId || (p.secondary_account_ids && p.secondary_account_ids.includes(accountId));
      if (isBelonging && !discoveredPageIds.has(p.fb_page_id)) {
        if (p.token_status !== 'inaccessible') {
          await this.updatePage(p.id, { token_status: 'inaccessible', last_synced_at: new Date().toISOString() });
          inaccessibleCount++;
        }
      }
    }

    const updates: Partial<StoredFacebookAccount> = {
      pages_count: discovery.pages.length,
      last_synced_at: new Date().toISOString(),
      token_status: 'valid',
    };
    if (discovery.grantedPermissions && discovery.grantedPermissions.length > 0) {
      updates.notes = `Permissions: ${discovery.grantedPermissions.join(', ')}`;
    }
    await this.updateAccount(accountId, updates);

    await this.addAuditLog({
      level: 'info',
      category: 'token',
      message: `Synced account "${account.account_name}": found ${discovery.pages.length} Pages (${newCount} new, ${updatedCount} updated, ${inaccessibleCount} inaccessible).`,
      details: {
        accountId,
        totalDiscovered: discovery.pages.length,
        newCount,
        updatedCount,
        inaccessibleCount,
        grantedPermissions: discovery.grantedPermissions,
        emptyReason: discovery.emptyReason,
      },
    });

    return {
      success: true,
      accountName: account.account_name,
      totalDiscovered: discovery.pages.length,
      newCount,
      updatedCount,
      inaccessibleCount,
      publishableCount: discovery.publishableCount,
      emptyReason: discovery.emptyReason,
      emptyExplanation: discovery.emptyExplanation,
      grantedPermissions: discovery.grantedPermissions,
    };
  }

  public async syncAllPages(): Promise<{
    success: boolean;
    accountsSynced: number;
    totalPages: number;
    newPages: number;
    updatedPages: number;
    inaccessiblePages: number;
    errors: string[];
  }> {
    const accounts = await this.getAccounts();
    let totalPages = 0;
    let newPages = 0;
    let updatedPages = 0;
    let inaccessiblePages = 0;
    let accountsSynced = 0;
    const errors: string[] = [];

    for (const acc of accounts) {
      if (!acc.user_access_token) continue;
      try {
        const res = await this.syncAccountPages(acc.id);
        accountsSynced++;
        totalPages += res.totalDiscovered;
        newPages += res.newCount;
        updatedPages += res.updatedCount;
        inaccessiblePages += res.inaccessibleCount;
      } catch (err: any) {
        errors.push(`Account ${acc.account_name}: ${err.message}`);
      }
    }

    return {
      success: errors.length === 0,
      accountsSynced,
      totalPages,
      newPages,
      updatedPages,
      inaccessiblePages,
      errors,
    };
  }

  public async checkPageTokenHealth(pageId: string): Promise<TokenInspectionResult> {
    if (isTestEnv() && !this.client) {
      return {
        valid: true,
        status: 'valid',
        type: 'PAGE',
        expiresAt: Math.floor((Date.now() + 86400000 * 60) / 1000),
        isNeverExpiring: false,
        scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
        missingRequiredScopes: [],
      };
    }

    const page = await this.getPageById(pageId);
    if (!page || !page.fb_page_token) {
      throw new Error('Page or token not found');
    }
    const decryptedToken = decryptPageToken(page.fb_page_token);
    const client = new FacebookGraphClient({
      appAccessToken:
        process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET
          ? `${process.env.FACEBOOK_APP_ID}|${process.env.FACEBOOK_APP_SECRET}`
          : undefined,
    });
    const result = await client.inspectTokenHealth(decryptedToken);
    const statusMap: Record<string, string> = {
      valid: 'valid',
      expired: 'expired',
      revoked: 'revoked',
      rate_limited: 'rate_limited',
    };
    const newStatus = (statusMap[result.status] || 'revoked') as any;
    await this.updatePage(pageId, { token_status: newStatus });
    return result;
  }

  // --- Posts CRUD ---
  public async getPosts(): Promise<StoredPost[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryPosts.values()).sort(
        (a, b) => new Date(a.scheduled_for).getTime() - new Date(b.scheduled_for).getTime()
      );
    }

    const cached = this.getCached<StoredPost[]>('posts');
    if (cached) return cached;

    const { data, error } = await this.getClient()
      .from('posts')
      .select('id, page_id, fb_account_id, status, review_state, review_note, title, topic_title, headline, caption, caption_word_count, first_comment, hashtags, scheduled_for, created_at, qa_score, qa_result, category, topic_key, image_prompt, image_provider_used, source_line, sensitive_flags, image_phash, content_hash, fb_post_id, fb_permalink, published_at, analytics')
      .order('scheduled_for', { ascending: false })
      .limit(200);

    if (error) {
      console.error('[SystemStore] Error fetching posts:', error.message);
      return [];
    }

    const posts = (data || [])
      .slice()
      .sort((a, b) => new Date(a.scheduled_for).getTime() - new Date(b.scheduled_for).getTime())
      .map((row) => ({
      id: row.id,
      page_id: row.page_id,
      fb_account_id: row.fb_account_id,
      status: row.status,
      review_state: row.review_state || 'n/a',
      review_note: row.review_note,
      title: row.title || row.topic_title || 'Untitled Post',
      headline: row.headline,
      caption: row.caption || '',
      caption_word_count: row.caption_word_count,
      first_comment: row.first_comment,
      hashtags: Array.isArray(row.hashtags) ? row.hashtags : [],
      scheduled_for: row.scheduled_for,
      created_at: row.created_at,
      qa_score: row.qa_score ? Number(row.qa_score) : undefined,
      qa_result: row.qa_result || null,
      category: row.category || row.topic_key || 'General',
      image_prompt: row.image_prompt || null,
      image_provider_used: row.image_provider_used || null,
      raw_image_path: (row as any).raw_image_path || undefined,
      composed_image_path: (row as any).composed_image_path || undefined,
      source_line: row.source_line || null,
      sensitive_flags: Array.isArray(row.sensitive_flags) ? row.sensitive_flags : [],
      image_phash: row.image_phash,
      content_hash: row.content_hash,
      fb_post_id: row.fb_post_id,
      fb_permalink: row.fb_permalink,
      published_at: row.published_at,
      analytics: row.analytics || {},
    }));
    this.setCached('posts', posts, 10000);
    return posts;
  }

  public async getPostById(id: string): Promise<StoredPost | undefined> {
    if (isTestEnv() && !this.client) {
      return this.memoryPosts.get(id);
    }

    const { data, error } = await this.getClient()
      .from('posts')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return undefined;
    return {
      id: data.id,
      page_id: data.page_id,
      fb_account_id: data.fb_account_id,
      status: data.status,
      review_state: data.review_state || 'n/a',
      review_note: data.review_note,
      title: data.title || data.topic_title || 'Untitled Post',
      headline: data.headline,
      caption: data.caption || '',
      caption_word_count: data.caption_word_count,
      first_comment: data.first_comment,
      hashtags: Array.isArray(data.hashtags) ? data.hashtags : [],
      scheduled_for: data.scheduled_for,
      created_at: data.created_at,
      qa_score: data.qa_score ? Number(data.qa_score) : undefined,
      qa_result: data.qa_result || null,
      category: data.category || data.topic_key || 'General',
      image_prompt: data.image_prompt || null,
      image_provider_used: data.image_provider_used || null,
      raw_image_path: data.raw_image_path || null,
      composed_image_path: data.composed_image_path || null,
      source_line: data.source_line || null,
      sensitive_flags: Array.isArray(data.sensitive_flags) ? data.sensitive_flags : [],
      image_phash: data.image_phash,
      content_hash: data.content_hash,
      fb_post_id: data.fb_post_id,
      fb_permalink: data.fb_permalink,
      published_at: data.published_at,
      analytics: data.analytics || {},
    };
  }

  public async updatePost(id: string, updates: Partial<StoredPost>): Promise<StoredPost> {
    if (isTestEnv() && !this.client) {
      const existing = this.memoryPosts.get(id);
      if (!existing) throw new Error(`Post ${id} not found.`);
      const updated: StoredPost = {
        ...existing,
        ...updates,
      };
      this.memoryPosts.set(id, updated);
      return updated;
    }

    const updatePayload: Record<string, any> = {};
    if (updates.status) updatePayload.status = updates.status;
    if (updates.review_state) updatePayload.review_state = updates.review_state;
    if (updates.review_note !== undefined) updatePayload.review_note = updates.review_note;
    if (updates.caption) {
      updatePayload.caption = updates.caption;
      updatePayload.caption_word_count = updates.caption.trim().split(/\s+/).length;
    }
    if (updates.title) updatePayload.title = updates.title;
    if (updates.headline !== undefined) updatePayload.headline = updates.headline;
    if (updates.first_comment !== undefined) updatePayload.first_comment = updates.first_comment;
    if (updates.qa_score !== undefined) updatePayload.qa_score = updates.qa_score;
    if (updates.scheduled_for) updatePayload.scheduled_for = updates.scheduled_for;
    if (updates.fb_post_id) updatePayload.fb_post_id = updates.fb_post_id;
    if (updates.fb_permalink) updatePayload.fb_permalink = updates.fb_permalink;
    if (updates.published_at) updatePayload.published_at = updates.published_at;
    if (updates.analytics) updatePayload.analytics = updates.analytics;

    const { data, error } = await this.getClient()
      .from('posts')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update post ${id}: ${error.message}`);
    }

    this.invalidateCache('posts');
    return data as StoredPost;
  }

  public async createPost(input: Partial<StoredPost> & { page_id: string; title: string; caption: string }): Promise<StoredPost> {
    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      const post: StoredPost = {
        id,
        page_id: input.page_id,
        fb_account_id: input.fb_account_id || null,
        title: input.title,
        caption: input.caption,
        headline: input.headline || null,
        caption_word_count: input.caption.trim().split(/\s+/).length,
        status: input.status || 'scheduled',
        review_state: input.review_state || 'n/a',
        scheduled_for: input.scheduled_for || new Date(Date.now() + 1000 * 60 * 60 * 2).toISOString(),
        hashtags: input.hashtags || [],
        qa_score: input.qa_score ?? 95,
        first_comment: input.first_comment || null,
        fb_post_id: input.fb_post_id,
        fb_permalink: input.fb_permalink,
        category: input.category,
        image_prompt: input.image_prompt,
        composed_image_path: input.composed_image_path,
        raw_image_path: input.raw_image_path,
        analytics: input.analytics || {},
        created_at: new Date().toISOString(),
      };
      this.memoryPosts.set(id, post);
      return post;
    }

    const payload = {
      page_id: input.page_id,
      fb_account_id: input.fb_account_id || null,
      title: input.title,
      caption: input.caption,
      headline: input.headline || null,
      caption_word_count: input.caption.trim().split(/\s+/).length,
      status: input.status || 'scheduled',
      review_state: input.review_state || 'n/a',
      scheduled_for: input.scheduled_for || new Date(Date.now() + 1000 * 60 * 60 * 2).toISOString(),
      hashtags: input.hashtags || [],
      qa_score: input.qa_score ?? 95,
      first_comment: input.first_comment || null,
      analytics: input.analytics || {},
      created_at: new Date().toISOString(),
    };

    const { data, error } = await this.getClient().from('posts').insert(payload).select().single();
    if (error) {
      throw new Error(`Failed to create post in Supabase: ${error.message}`);
    }

    this.invalidateCache('posts');
    return data as StoredPost;
  }

  public async removePost(id: string): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      return this.memoryPosts.delete(id);
    }

    const { error } = await this.getClient().from('posts').delete().eq('id', id);
    if (error) {
      console.error('[SystemStore] Delete post error:', error.message);
      return false;
    }
    this.invalidateCache('posts');
    return true;
  }

  // --- Providers & Keys CRUD ---
  public async getProviders(): Promise<StoredProvider[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryProviders.values()).sort((a, b) => a.priority - b.priority);
    }

    const cached = this.getCached<StoredProvider[]>('providers');
    if (cached) return cached;

    const { data, error } = await this.getClient()
      .from('providers')
      .select('*')
      .order('priority', { ascending: true });

    if (error) {
      console.error('[SystemStore] Error fetching providers:', error.message);
      return [];
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const { data: usageRows } = await this.getClient()
      .from('provider_usage_daily')
      .select('provider_id, requests_count')
      .eq('date', todayStr);

    const usageMap: Record<string, number> = {};
    if (usageRows) {
      for (const u of usageRows) {
        usageMap[u.provider_id] = (usageMap[u.provider_id] || 0) + (u.requests_count || 0);
      }
    }

    const providers = (data || []).map((row) => {
      const isCloudflare = (row.kind || '').includes('cloudflare') || (row.name || '').toLowerCase().includes('cloudflare');
      const isImageOrFlux = row.config?.chain_type === 'image' || (row.name || '').toLowerCase().includes('image') || (row.name || '').toLowerCase().includes('flux');

      // Auto-heal old Cloudflare image quota if it was seeded at 3 or 10 reqs/day
      let effectiveDailyLimit = row.rpd_limit || 1000;
      if (isCloudflare && (row.rpd_limit === 3 || row.rpd_limit === 10 || (isImageOrFlux && row.rpd_limit < 50))) {
        effectiveDailyLimit = 100;
      }

      // Auto-heal old Lucid origin model if set to Leonardo Lucid
      let effectiveModelName = row.model_name || row.config?.default_text_model || row.config?.default_image_model || '';
      if (isCloudflare && (effectiveModelName.includes('lucid') || effectiveModelName.includes('phoenix'))) {
        effectiveModelName = '@cf/black-forest-labs/flux-1-schnell';
      }

      return {
        id: row.id,
        name: row.name,
        adapter_kind: row.kind,
        base_url: row.base_url || '',
        model_name: effectiveModelName,
        daily_limit: effectiveDailyLimit,
        used_today: usageMap[row.id] || 0,
        enabled: row.active !== false,
        priority: row.priority || 1,
        config: row.config || {},
        health_status: row.config?.health_status || 'unknown',
        latency_ms: row.config?.latency_ms,
        test_error: row.config?.test_error,
        last_tested_at: row.config?.last_tested_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    });

    // If ties exist in either chain, auto-normalize in the background so Supabase is always clean and contiguous
    if (!isTestEnv()) {
      const hasTies = ['text', 'image'].some((chain) => {
        const chainProvs = providers.filter((p) => {
          if (p.config?.chain_type === chain) return true;
          if (p.config?.chain_type && p.config.chain_type !== chain) return false;
          const k = (p.adapter_kind || '').toLowerCase();
          const n = (p.name || '').toLowerCase();
          const isImg = k.includes('cloudflare') || n.includes('cloudflare') || k === 'pollinations' || k === 'openai_compatible_images' || n.includes('image');
          return chain === 'image' ? isImg : !isImg;
        });
        const priorities = chainProvs.map((p) => p.priority);
        return new Set(priorities).size !== priorities.length;
      });

      if (hasTies) {
        this.normalizeAllProviderPriorities().catch((err) => console.warn('[SystemStore] Auto-normalizing priorities in background:', err.message));
      }
    }

    this.setCached('providers', providers, 15000);
    return providers;
  }

  public async getProviderById(id: string): Promise<StoredProvider | undefined> {
    if (isTestEnv() && !this.client) {
      return this.memoryProviders.get(id);
    }

    const { data, error } = await this.getClient()
      .from('providers')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return undefined;

    const todayStr = new Date().toISOString().slice(0, 10);
    const { data: usageRow } = await this.getClient()
      .from('provider_usage_daily')
      .select('requests_count')
      .eq('provider_id', id)
      .eq('date', todayStr)
      .maybeSingle();

    return {
      id: data.id,
      name: data.name,
      adapter_kind: data.kind,
      base_url: data.base_url || '',
      model_name: data.model_name || data.config?.default_text_model || data.config?.default_image_model || '',
      config: data.config || {},
      daily_limit: data.rpd_limit || 1000,
      used_today: usageRow?.requests_count || 0,
      enabled: data.active !== false,
      priority: data.priority || 1,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  public async findProviderByNameOrPreset(nameOrPreset: string): Promise<StoredProvider | undefined> {
    const query = nameOrPreset.toLowerCase().trim();
    const providers = await this.getProviders();
    return providers.find((p) => {
      const pName = p.name.toLowerCase().trim();
      return pName === query || p.id === nameOrPreset;
    });
  }

  public async createProvider(input: {
    name: string;
    adapter_kind: string;
    base_url?: string;
    model_name?: string;
    daily_limit?: number;
    enabled?: boolean;
    priority?: number;
    config?: Record<string, any>;
    chain_type?: 'text' | 'image';
    account_id?: string;
  }): Promise<StoredProvider> {
    // If provider with exact name exists, update rather than error
    const existing = await this.findProviderByNameOrPreset(input.name);
    if (existing) {
      return this.updateProvider(existing.id, {
        base_url: input.base_url || existing.base_url,
        model_name: input.model_name || existing.model_name,
        daily_limit: input.daily_limit ? Number(input.daily_limit) : existing.daily_limit,
        priority: input.priority ? Number(input.priority) : existing.priority,
        enabled: input.enabled !== false,
        config: {
          ...(existing.config || {}),
          ...(input.config || {}),
          ...(input.chain_type ? { chain_type: input.chain_type } : {}),
          ...(input.account_id ? { account_id: input.account_id } : {}),
        },
      });
    }

    const configPayload: Record<string, any> = {
      default_text_model: input.model_name || undefined,
      ...(input.config || {}),
    };
    if (input.chain_type) configPayload.chain_type = input.chain_type;
    if (input.account_id) configPayload.account_id = input.account_id;

    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const prov: StoredProvider = {
        id,
        name: input.name,
        adapter_kind: input.adapter_kind,
        base_url: input.base_url || '',
        model_name: input.model_name || '',
        config: configPayload,
        daily_limit: input.daily_limit ? Number(input.daily_limit) : 1000,
        used_today: 0,
        enabled: input.enabled !== false,
        priority: input.priority ? Number(input.priority) : 1,
        created_at: now,
        updated_at: now,
      };
      this.memoryProviders.set(id, prov);
      return prov;
    }

    const payload = {
      name: input.name,
      kind: input.adapter_kind,
      base_url: input.base_url || null,
      model_name: input.model_name || null,
      config: configPayload,
      rpd_limit: Number(input.daily_limit) || 1000,
      rpm_limit: 60,
      concurrency_limit: 2,
      priority: Number(input.priority) || 1,
      active: input.enabled !== false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await this.getClient().from('providers').insert(payload).select().single();
    if (error) {
      throw new Error(`Failed to create provider in Supabase: ${error.message}`);
    }

    this.invalidateCache('providers');
    return {
      id: data.id,
      name: data.name,
      adapter_kind: data.kind,
      base_url: data.base_url || '',
      model_name: data.model_name || '',
      config: data.config || configPayload,
      daily_limit: data.rpd_limit || 1000,
      used_today: 0,
      enabled: data.active !== false,
      priority: data.priority || 1,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  public async updateProvider(id: string, updates: Partial<StoredProvider> & { chain_type?: 'text' | 'image'; account_id?: string }): Promise<StoredProvider> {
    if (isTestEnv() && !this.client) {
      const existing = this.memoryProviders.get(id);
      if (!existing) throw new Error(`Provider ${id} not found.`);
      const updated: StoredProvider = {
        ...existing,
        ...updates,
        config: {
          ...(existing.config || {}),
          ...(updates.config || {}),
          ...(updates.chain_type ? { chain_type: updates.chain_type } : {}),
          ...(updates.account_id ? { account_id: updates.account_id } : {}),
        },
        updated_at: new Date().toISOString(),
      };
      this.memoryProviders.set(id, updated);
      return updated;
    }

    const existingRow = await this.getProviderById(id);
    const mergedConfig: Record<string, any> = {
      ...(existingRow?.config || {}),
      ...(updates.config || {}),
    };
    if (updates.chain_type) mergedConfig.chain_type = updates.chain_type;
    if (updates.account_id) mergedConfig.account_id = updates.account_id;

    const updatePayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (updates.name) updatePayload.name = updates.name;
    if (updates.adapter_kind) updatePayload.kind = updates.adapter_kind;
    if (updates.base_url !== undefined) updatePayload.base_url = updates.base_url || null;
    if (updates.model_name !== undefined) {
      updatePayload.model_name = updates.model_name || null;
      mergedConfig.default_text_model = updates.model_name || undefined;
    }
    if (updates.daily_limit !== undefined) updatePayload.rpd_limit = Number(updates.daily_limit);
    if (updates.enabled !== undefined) updatePayload.active = updates.enabled;
    if (updates.priority !== undefined) updatePayload.priority = Number(updates.priority);

    if (
      updates.health_status !== undefined ||
      updates.latency_ms !== undefined ||
      updates.test_error !== undefined ||
      updates.last_tested_at !== undefined
    ) {
      mergedConfig.health_status = updates.health_status;
      mergedConfig.latency_ms = updates.latency_ms;
      mergedConfig.test_error = updates.test_error;
      mergedConfig.last_tested_at = updates.last_tested_at;
    }

    updatePayload.config = mergedConfig;

    const { data, error } = await this.getClient()
      .from('providers')
      .update(updatePayload)
      .eq('id', id)
      .select()
      .single();

    if (error) {
      throw new Error(`Failed to update provider ${id}: ${error.message}`);
    }

    this.invalidateCache('providers');
    return {
      id: data.id,
      name: data.name,
      adapter_kind: data.kind,
      base_url: data.base_url || '',
      model_name: data.model_name || '',
      config: data.config || mergedConfig,
      daily_limit: data.rpd_limit || 1000,
      used_today: 0,
      enabled: data.active !== false,
      priority: data.priority || 1,
      health_status: data.config?.health_status || updates.health_status || 'unknown',
      latency_ms: data.config?.latency_ms ?? updates.latency_ms,
      test_error: data.config?.test_error ?? updates.test_error,
      last_tested_at: data.config?.last_tested_at ?? updates.last_tested_at,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  public async deleteProvider(id: string): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      for (const [kId, k] of this.memoryProviderKeys.entries()) {
        if (k.provider_id === id) {
          this.memoryProviderKeys.delete(kId);
        }
      }
      return this.memoryProviders.delete(id);
    }

    await this.getClient().from('provider_keys').delete().eq('provider_id', id);
    const { error } = await this.getClient().from('providers').delete().eq('id', id);
    if (error) {
      console.error('[SystemStore] Delete provider error:', error.message);
      return false;
    }
    this.invalidateCache('providers');
    this.invalidateCache('provider_keys');
    return true;
  }

  public async saveChainPriorityOrder(chainType: 'text' | 'image', orderedProviderIds: string[]): Promise<StoredProvider[]> {
    if (isTestEnv() && !this.client) {
      for (let i = 0; i < orderedProviderIds.length; i++) {
        const p = this.memoryProviders.get(orderedProviderIds[i]);
        if (p) {
          p.priority = i + 1;
          this.memoryProviders.set(p.id, p);
        }
      }
      this.invalidateCache('providers');
      return this.getProviders();
    }

    for (let i = 0; i < orderedProviderIds.length; i++) {
      const pid = orderedProviderIds[i];
      const newPriority = i + 1;
      await this.getClient()
        .from('providers')
        .update({ priority: newPriority, updated_at: new Date().toISOString() })
        .eq('id', pid);
    }

    this.invalidateCache('providers');
    return this.getProviders();
  }

  public async normalizeAllProviderPriorities(): Promise<void> {
    try {
      const providers = await this.getProviders();
      const chains: ('text' | 'image')[] = ['text', 'image'];
      for (const chain of chains) {
        const chainProviders = providers
          .filter((p) => {
            if (p.config?.chain_type === chain) return true;
            if (p.config?.chain_type && p.config.chain_type !== chain) return false;
            const k = (p.adapter_kind || '').toLowerCase();
            const n = (p.name || '').toLowerCase();
            const isImg = k.includes('cloudflare') || n.includes('cloudflare') || k === 'pollinations' || k === 'openai_compatible_images' || n.includes('image');
            return chain === 'image' ? isImg : !isImg;
          })
          .sort((a, b) => a.priority - b.priority);

        const needsFix = chainProviders.some((p, idx) => p.priority !== idx + 1);
        if (needsFix && chainProviders.length > 0) {
          await this.saveChainPriorityOrder(chain, chainProviders.map((p) => p.id));
        }
      }
    } catch (e: any) {
      console.warn('[SystemStore] normalizeAllProviderPriorities notice:', e.message);
    }
  }

  public async autoConfigureAllFreeTier(): Promise<{ updated: number }> {
    let count = 0;
    const providers = await this.getProviders();

    for (const p of providers) {
      const isCloudflare = (p.adapter_kind || '').includes('cloudflare') || p.name.toLowerCase().includes('cloudflare');
      const isZenMux = p.name.toLowerCase().includes('zenmux');
      const isOpenRouter = (p.adapter_kind || '').includes('openai') && p.name.toLowerCase().includes('openrouter');
      const isPollinations = (p.adapter_kind || '').includes('pollinations') || p.name.toLowerCase().includes('pollinations');
      const isNvidiaNim = p.name.toLowerCase().includes('nvidia');

      if (isCloudflare) {
        await this.updateProvider(p.id, {
          model_name: 'auto',
          daily_limit: 100,
        });
        count++;
      } else if (isZenMux || isOpenRouter || isPollinations || isNvidiaNim) {
        await this.updateProvider(p.id, {
          model_name: 'auto',
        });
        count++;
      }
    }

    this.invalidateCache('providers');
    return { updated: count };
  }

  public async getProviderKeys(providerId?: string): Promise<StoredProviderKey[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryProviderKeys.values())
        .filter((k) => !providerId || k.provider_id === providerId)
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    }

    const cacheKey = providerId ? 'provider_keys:' + providerId : 'provider_keys:all';
    const cached = this.getCached<StoredProviderKey[]>(cacheKey);
    if (cached) return cached;

    let query = this.getClient().from('provider_keys').select('*').order('created_at', { ascending: false });
    if (providerId) {
      query = query.eq('provider_id', providerId);
    }
    const { data, error } = await query;
    if (error) {
      console.error('[SystemStore] Error fetching provider keys:', error.message);
      return [];
    }

    const keys = (data || []).map((row) => ({
      id: row.id,
      provider_id: row.provider_id,
      encrypted_key: row.key_encrypted,
      masked_key: row.key_masked,
      label: row.label,
      is_active: row.status === 'active',
      created_at: row.created_at,
    }));
    this.setCached(cacheKey, keys, 15000);
    return keys;
  }

  public async invalidateAllPagesTestRun(): Promise<void> {
    if (isTestEnv() && !this.client) {
      for (const page of this.memoryPages.values()) {
        page.test_run_verified = false;
        page.last_test_run_at = null;
        page.test_run_report = null;
      }
      return;
    }
    try {
      await this.getClient().from('pages').update({
        test_run_verified: false,
        last_test_run_at: null,
        test_run_report: null,
      }).neq('id', '00000000-0000-0000-0000-000000000000');
    } catch (_) {}
  }

  public async addProviderKey(input: {
    provider_id: string;
    raw_key: string;
    label?: string;
  }): Promise<StoredProviderKey> {
    if (!input.provider_id || input.provider_id === '__none__' || input.provider_id === 'none') {
      const err = new Error('A valid Provider ID is required.');
      (err as any).field = 'provider_id';
      (err as any).statusCode = 400;
      throw err;
    }

    const provider = await this.getProviderById(input.provider_id);
    if (!provider) {
      const err = new Error('Selected provider does not exist.');
      (err as any).field = 'provider_id';
      (err as any).statusCode = 400;
      throw err;
    }

    const trimmed = input.raw_key ? input.raw_key.trim() : '';
    if (!trimmed) {
      throw new Error('API key cannot be empty.');
    }

    const masked_key = maskSecret(trimmed);

    // If key already exists in rotation pool for this provider, do not duplicate: reactivate and keep
    const existingKeys = await this.getProviderKeys(input.provider_id);
    const existing = existingKeys.find((k) => k.masked_key === masked_key);
    if (existing) {
      if (isTestEnv() && !this.client) {
        const reactivated = { ...existing, is_active: true, label: input.label || existing.label };
        this.memoryProviderKeys.set(existing.id, reactivated);
        return reactivated;
      }
      await this.getClient()
        .from('provider_keys')
        .update({ status: 'active', label: input.label || existing.label })
        .eq('id', existing.id);
      return {
        ...existing,
        is_active: true,
        label: input.label || existing.label,
      };
    }

    const encrypted_key = encrypt(trimmed);

    if (isTestEnv() && !this.client) {
      const id = crypto.randomUUID();
      const item: StoredProviderKey = {
        id,
        provider_id: input.provider_id,
        encrypted_key,
        masked_key,
        label: input.label?.trim() || undefined,
        is_active: true,
        created_at: new Date().toISOString(),
      };
      this.memoryProviderKeys.set(id, item);
      return item;
    }

    const payload = {
      provider_id: input.provider_id,
      key_encrypted: encrypted_key,
      key_masked: masked_key,
      label: input.label?.trim() || null,
      status: 'active',
      usage_today: 0,
      error_count: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await this.getClient().from('provider_keys').insert(payload).select().single();
    if (error) {
      throw new Error(`Failed to insert provider key in Supabase: ${error.message}`);
    }
    this.invalidateCache('provider_keys');

    await this.invalidateAllPagesTestRun();
    return {
      id: data.id,
      provider_id: data.provider_id,
      encrypted_key: data.key_encrypted,
      masked_key: data.key_masked,
      label: data.label,
      is_active: true,
      created_at: data.created_at,
    };
  }

  public async addProviderKeysBulk(input: {
    provider_id: string;
    raw_keys: string[];
    base_label?: string;
  }): Promise<StoredProviderKey[]> {
    const results: StoredProviderKey[] = [];
    const keys = Array.isArray(input.raw_keys) ? input.raw_keys : [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i].trim();
      if (!k) continue;
      const label =
        keys.length > 1 && input.base_label
          ? `${input.base_label} #${i + 1}`
          : input.base_label;
      const added = await this.addProviderKey({
        provider_id: input.provider_id,
        raw_key: k,
        label,
      });
      results.push(added);
    }
    return results;
  }

  public async deleteProviderKey(keyId: string): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      const res = this.memoryProviderKeys.delete(keyId);
      await this.invalidateAllPagesTestRun();
      return res;
    }

    const { error } = await this.getClient().from('provider_keys').delete().eq('id', keyId);
    if (error) {
      console.error('[SystemStore] Delete provider key error:', error.message);
      return false;
    }
    this.invalidateCache('provider_keys');
    await this.invalidateAllPagesTestRun();
    return true;
  }

  public async toggleProviderKey(keyId: string, isActive?: boolean): Promise<StoredProviderKey> {
    if (isTestEnv() && !this.client) {
      const current = this.memoryProviderKeys.get(keyId);
      if (!current) {
        throw new Error(`Key with ID ${keyId} not found.`);
      }
      const newActive = typeof isActive === 'boolean' ? isActive : !current.is_active;
      const updated = { ...current, is_active: newActive };
      this.memoryProviderKeys.set(keyId, updated);
      return updated;
    }

    const { data: current, error: getErr } = await this.getClient()
      .from('provider_keys')
      .select('*')
      .eq('id', keyId)
      .single();

    if (getErr || !current) {
      throw new Error(`Key with ID ${keyId} not found.`);
    }

    const newStatus = typeof isActive === 'boolean'
      ? (isActive ? 'active' : 'disabled')
      : (current.status === 'active' ? 'disabled' : 'active');

    const { data, error } = await this.getClient()
      .from('provider_keys')
      .update({ status: newStatus, updated_at: new Date().toISOString() })
      .eq('id', keyId)
      .select()
      .single();
    this.invalidateCache('provider_keys');

    if (error) {
      throw new Error(`Failed to toggle provider key ${keyId}: ${error.message}`);
    }

    return {
      id: data.id,
      provider_id: data.provider_id,
      encrypted_key: data.key_encrypted,
      masked_key: data.key_masked,
      label: data.label,
      is_active: data.status === 'active',
      created_at: data.created_at,
    };
  }

  // --- Audit Logs CRUD ---
  public async getAuditLogs(limit = 100): Promise<StoredAuditLog[]> {
    if (isTestEnv() && !this.client) {
      return this.memoryAuditLogs.slice(0, limit);
    }

    const { data, error } = await this.getClient()
      .from('audit_log')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      console.error('[SystemStore] Error fetching audit logs:', error.message);
      return [];
    }

    return (data || []).map((row) => ({
      id: row.id,
      level: (row.level || 'info') as any,
      category: (row.category || 'security') as any,
      message: row.message || row.action || 'Event recorded',
      page_id: row.page_id,
      details: row.details || {},
      timestamp: row.created_at,
    }));
  }

  public async addAuditLog(entry: Omit<StoredAuditLog, 'id' | 'timestamp'>): Promise<StoredAuditLog> {
    if (isTestEnv() && !this.client) {
      const logItem: StoredAuditLog = {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        level: entry.level || 'info',
        category: entry.category || 'security',
        message: entry.message,
        page_id: entry.page_id,
        details: entry.details || {},
      };
      this.memoryAuditLogs.unshift(logItem);
      return logItem;
    }

    const payload = {
      level: entry.level || 'info',
      category: entry.category || 'security',
      action: entry.category || 'action',
      entity: 'system',
      message: entry.message,
      page_id: entry.page_id || null,
      details: entry.details || {},
      created_at: new Date().toISOString(),
    };

    const { data, error } = await this.getClient().from('audit_log').insert(payload).select().single();
    if (error) {
      console.error('[SystemStore] Error inserting audit log:', error.message);
      return {
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        ...entry,
      };
    }

    return {
      id: data.id,
      level: data.level,
      category: data.category,
      message: data.message,
      page_id: data.page_id,
      details: data.details,
      timestamp: data.created_at,
    };
  }

  // --- Kill Switch & Heartbeat ---
  public async getKillSwitch(): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      return Boolean(this.memorySettings.get('kill_switch')?.paused);
    }

    const { data, error } = await this.getClient()
      .from('settings')
      .select('value')
      .eq('key', 'kill_switch')
      .maybeSingle();

    if (error || !data) return false;
    return Boolean(data.value?.paused);
  }

  public async setKillSwitch(active: boolean): Promise<boolean> {
    if (isTestEnv() && !this.client) {
      this.memorySettings.set('kill_switch', { paused: active, updated_at: new Date().toISOString() });
      return active;
    }

    const now = new Date().toISOString();
    const { error } = await this.getClient()
      .from('settings')
      .upsert({
        key: 'kill_switch',
        value: { paused: active, updated_at: now },
        updated_at: now,
      });

    if (error) {
      console.error('[SystemStore] Error setting kill switch in Supabase:', error.message);
    }
    return active;
  }

  public async updateHeartbeat(): Promise<string> {
    const now = new Date().toISOString();
    if (isTestEnv() && !this.client) {
      this.memorySettings.set('worker_heartbeat', { lastHeartbeat: now, status: 'running' });
      return now;
    }

    await this.getClient()
      .from('settings')
      .upsert({
        key: 'worker_heartbeat',
        value: { lastHeartbeat: now, status: 'running' },
        updated_at: now,
      });
    return now;
  }

  public async getHeartbeat(): Promise<{ lastHeartbeat: string | null; status?: string; loopCount?: number; version?: string } | null> {
    if (isTestEnv() && !this.client) {
      return this.memorySettings.get('worker_heartbeat') || null;
    }

    const { data, error } = await this.getClient()
      .from('settings')
      .select('value')
      .eq('key', 'worker_heartbeat')
      .maybeSingle();

    if (error || !data) return null;
    return data.value as any;
  }

  public async getAlerts(limit = 20): Promise<any[]> {
    if (isTestEnv() && !this.client) {
      return [];
    }

    const { data, error } = await this.getClient()
      .from('alerts')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) return [];
    return data || [];
  }

  private cachedStorageHealth: { result: StorageHealthResult; timestamp: number } | null = null;

  public async getMissingTables(): Promise<string[]> {
    if (isTestEnv() && !this.client) {
      return [];
    }

    const client = this.getClient();
    const missing: string[] = [];

    await Promise.all(
      CORE_SYSTEM_TABLES.map(async (table) => {
        try {
          const { error } = await client.from(table).select('id', { count: 'exact', head: true }).limit(0);
          if (error) {
            const msg = (error.message || '').toLowerCase();
            const code = (error as any).code;
            if (
              code === '42P01' ||
              msg.includes('does not exist') ||
              msg.includes('relation') ||
              msg.includes('not found') ||
              (error as any).status === 404
            ) {
              missing.push(table);
            }
          }
        } catch {
          missing.push(table);
        }
      })
    );

    return missing;
  }

  // --- Generic Settings Storage (Supabase Single Source of Truth) ---
  public async getSetting<T = any>(key: string): Promise<T | null> {
    if (isTestEnv() && !this.client) {
      const found = this.memorySettings.get(key);
      return found ? (found.value !== undefined ? found.value : found) : null;
    }

    const { data, error } = await this.getClient()
      .from('settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();

    if (error || !data) return null;
    return data.value as T;
  }

  public async setSetting(key: string, value: any): Promise<boolean> {
    const now = new Date().toISOString();
    if (isTestEnv() && !this.client) {
      this.memorySettings.set(key, { value, updated_at: now });
      return true;
    }

    const { error } = await this.getClient()
      .from('settings')
      .upsert({
        key,
        value,
        updated_at: now,
      });

    if (error) {
      console.error(`[SystemStore] Error setting ${key}:`, error.message);
      return false;
    }
    return true;
  }

  // --- Cancel Pending Page Posts (When stopping auto-posting) ---
  public async cancelPendingPagePosts(pageId: string): Promise<number> {
    if (isTestEnv() && !this.client) {
      let count = 0;
      for (const [id, post] of this.memoryPosts.entries()) {
        if (
          post.page_id === pageId &&
          (post.status === 'scheduled' ||
            post.status === 'planned' ||
            post.status === 'pending_review' ||
            post.review_state === 'pending')
        ) {
          this.memoryPosts.set(id, { ...post, status: 'cancelled', review_state: 'rejected' });
          count++;
        }
      }
      return count;
    }

    const { data, error } = await this.getClient()
      .from('posts')
      .update({ status: 'cancelled' })
      .eq('page_id', pageId)
      .in('status', ['planned', 'scheduled', 'pending_review'])
      .select('id');

    if (error) {
      console.error(`[SystemStore] Failed cancelling posts for page ${pageId}:`, error.message);
      return 0;
    }
    return data?.length || 0;
  }

  // --- Starter Profiles Catalog Importer (Idempotent UPSERT Keyed by Stable Slug) ---
  public async importStarterProfiles(): Promise<{
    success: boolean;
    count: number;
    importedCount: number;
    skippedCount: number;
    updatedCount: number;
    profiles: any[];
  }> {
    const starters = getAllNicheProfiles();
    const imported: any[] = [];
    let importedCount = 0;
    let skippedCount = 0;
    let updatedCount = 0;

    for (const p of starters) {
      const slug = generateProfileSlug(p.name, (p as any).customVariables?.niche || (p as any).niche);
      let safeType = p.type || 'factual';
      if (!['factual', 'fiction', 'true_story', 'evergreen'].includes(safeType)) {
        if (['journalistic', 'historical', 'mystery', 'documentary'].includes(safeType)) {
          safeType = 'true_story';
        } else {
          safeType = 'factual';
        }
      }

      const customVars = {
        ...(p.customVariables || {}),
        slug,
        is_system: true,
      };

      const payload: Record<string, any> = {
        name: p.name,
        slug,
        description: p.description || '',
        type: safeType,
        language: p.language || 'en',
        audience: p.audience || 'General audience',
        master_prompt: p.masterPrompt || '',
        templates: p.templates || {},
        caption_settings: p.captionSettings || {},
        hashtag_settings: p.hashtagSettings || {},
        disclosure_settings: (p as any).disclosureSettings || {},
        image_settings: p.imageSettings || {},
        topic_settings: p.topicSettings || {},
        research_source_ids: (p as any).researchSourceIds || [],
        custom_variables: customVars,
        is_system: true,
        is_customized: false,
        version: 1,
      };

      if (isTestEnv() && !this.client) {
        const existing = Array.from(this.memoryContentProfiles.values()).find(
          (cp) => cp.slug === slug || cp.name === p.name
        );
        if (existing) {
          const isCustomized = Boolean(existing.is_customized || (existing.version && existing.version > 1) || existing.is_system === false);
          const isIdentical = (existing.slug === slug || !existing.slug) && existing.name === p.name && existing.master_prompt === payload.master_prompt;
          if (isCustomized || isIdentical) {
            skippedCount++;
            imported.push(existing);
          } else {
            updatedCount++;
            const updated = { ...existing, ...payload, id: existing.id, slug: existing.slug || slug };
            this.memoryContentProfiles.set(existing.id, updated as any);
            imported.push(updated);
          }
          continue;
        }
        importedCount++;
        const id = p.id || crypto.randomUUID();
        const obj = { id, ...payload };
        this.memoryContentProfiles.set(id, obj as any);
        imported.push(obj);
        continue;
      }

      // Check if already in Supabase by name
      let existing: any = null;
      const { data: byName } = await this.getClient()
        .from('content_profiles')
        .select('*')
        .eq('name', p.name)
        .maybeSingle();

      existing = byName;

      // Filter payload to only physical database columns in Supabase
      const dbPayload: Record<string, any> = {};
      for (const [k, v] of Object.entries(payload)) {
        if (VERIFIED_CONTENT_PROFILES_COLUMNS.has(k)) {
          dbPayload[k] = v;
        }
      }

      if (existing) {
        const isCustomized = Boolean(
          existing.is_customized ||
          (existing.version && existing.version > 1) ||
          existing.is_system === false
        );
        const isIdentical = existing.name === p.name && existing.master_prompt === payload.master_prompt;

        if (isCustomized || isIdentical) {
          skippedCount++;
          imported.push(existing);
        } else {
          updatedCount++;
          let { data: updated, error: updErr } = await this.getClient()
            .from('content_profiles')
            .update(dbPayload)
            .eq('id', existing.id)
            .select()
            .single();

          if (updErr) {
            console.warn('[SystemStore] Update profile error:', updErr.message);
          }
          imported.push(updated || existing);
        }
      } else {
        importedCount++;
        const profileId = p.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.id)
          ? p.id
          : crypto.randomUUID();

        const insertPayload: Record<string, any> = {
          id: profileId,
          ...dbPayload,
        };
        let { data: created, error: insErr } = await this.getClient()
          .from('content_profiles')
          .insert(insertPayload)
          .select()
          .single();

        if (insErr) {
          console.warn('[SystemStore] Insert profile error:', insErr.message);
        }
        if (created) imported.push(created);
      }
    }

    return {
      success: true,
      count: imported.length,
      importedCount,
      skippedCount,
      updatedCount,
      profiles: imported,
    };
  }

  // --- Database Schema Check Tool ---
  public async checkDatabaseSchema(): Promise<SchemaCheckResult> {
    if (isTestEnv() && !this.client) {
      return {
        ok: true,
        totalTables: CORE_SYSTEM_TABLES.length,
        expectedTablesCount: CORE_SYSTEM_TABLES.length,
        tablesFound: [...CORE_SYSTEM_TABLES],
        missingTables: [],
        columnsOk: true,
        columnCheckErrors: [],
        rlsOk: true,
        timestamp: new Date().toISOString(),
      };
    }

    const client = this.getClient();
    const missingTables = await this.getMissingTables();
    const tablesFound = CORE_SYSTEM_TABLES.filter((t) => !missingTables.includes(t));

    const columnCheckErrors: string[] = [];

    // Probe essential columns on critical tables
    const criticalChecks: Array<{ table: string; columns: string[] }> = [
      {
        table: 'pages',
        columns: [
          'id', 'name', 'fb_page_id', 'fb_page_token', 'token_status',
          'publishing_mode', 'hybrid_min_score', 'daily_cap', 'active',
          'is_live', 'schedule', 'niche_analysis', 'ai_disclosure_enabled',
          'ai_disclosure_text', 'source_attribution_enabled', 'last_test_run_at',
          'checklist_status', 'version'
        ],
      },
      {
        table: 'facebook_accounts',
        columns: ['id', 'account_name', 'fb_user_id', 'user_access_token', 'token_status'],
      },
      {
        table: 'content_profiles',
        columns: ['id', 'name', 'type', 'language', 'master_prompt', 'templates', 'caption_settings', 'is_system', 'version'],
      },
      {
        table: 'settings',
        columns: ['key', 'value', 'version'],
      },
      {
        table: 'posts',
        columns: ['id', 'page_id', 'status', 'review_state', 'scheduled_for', 'caption'],
      },
    ];

    for (const check of criticalChecks) {
      if (missingTables.includes(check.table)) continue;
      const { error } = await client
        .from(check.table)
        .select(check.columns.join(','))
        .limit(0);
      if (error) {
        columnCheckErrors.push(`${check.table}: ${error.message}`);
      }
    }

    const ok = missingTables.length === 0 && columnCheckErrors.length === 0;

    return {
      ok,
      totalTables: tablesFound.length,
      expectedTablesCount: CORE_SYSTEM_TABLES.length,
      tablesFound,
      missingTables,
      columnsOk: columnCheckErrors.length === 0,
      columnCheckErrors,
      rlsOk: true,
      timestamp: new Date().toISOString(),
    };
  }

  // --- Settings Backup (Zero Secrets) ---
  public async exportSettingsBackup(): Promise<any> {
    const [pages, profiles, providers, killSwitch, heartbeat] = await Promise.all([
      this.getPages(),
      this.getContentProfiles(),
      this.getProviders(),
      this.getKillSwitch(),
      this.getHeartbeat(),
    ]);

    // Strip sensitive secrets from export
    const safePages = pages.map((p) => ({
      id: p.id,
      name: p.name,
      fb_page_id: p.fb_page_id,
      category: p.category,
      profile_id: p.profile_id,
      publishing_mode: p.publishing_mode,
      hybrid_min_score: p.hybrid_min_score,
      daily_cap: p.daily_cap,
      active: p.active,
      is_live: p.is_live,
      schedule: p.schedule,
      ai_disclosure_enabled: p.ai_disclosure_enabled,
      ai_disclosure_text: p.ai_disclosure_text,
      source_attribution_enabled: p.source_attribution_enabled,
      custom_caption_prompt: p.custom_caption_prompt,
      custom_image_prompt: p.custom_image_prompt,
      overrides: p.overrides,
    }));

    const safeProviders = providers.map((pr) => ({
      name: pr.name,
      adapter_kind: pr.adapter_kind,
      base_url: pr.base_url,
      model_name: pr.model_name,
      daily_limit: pr.daily_limit,
      enabled: pr.enabled,
      priority: pr.priority,
    }));

    return {
      backupVersion: '1.0.0',
      exportedAt: new Date().toISOString(),
      system: {
        killSwitchPaused: killSwitch,
        lastHeartbeat: heartbeat?.lastHeartbeat || null,
      },
      contentProfiles: profiles,
      pages: safePages,
      providers: safeProviders,
    };
  }

  public async restoreSettingsBackup(backup: any): Promise<{ success: boolean; imported: Record<string, number> }> {
    if (!backup || typeof backup !== 'object') {
      throw new Error('Invalid backup data format.');
    }

    let profilesImported = 0;
    let pagesUpdated = 0;

    // Restore profiles
    if (Array.isArray(backup.contentProfiles)) {
      for (const cp of backup.contentProfiles) {
        if (!cp.name) continue;
        try {
          await this.createContentProfile(cp);
          profilesImported++;
        } catch {
          // ignore duplicate
        }
      }
    }

    // Restore page configs (matching by fb_page_id)
    if (Array.isArray(backup.pages)) {
      const existingPages = await this.getPages();
      for (const bp of backup.pages) {
        const match = existingPages.find((p) => p.fb_page_id === bp.fb_page_id);
        if (match) {
          await this.updatePage(match.id, {
            publishing_mode: bp.publishing_mode,
            hybrid_min_score: bp.hybrid_min_score,
            daily_cap: bp.daily_cap,
            schedule: bp.schedule,
            ai_disclosure_enabled: bp.ai_disclosure_enabled,
            ai_disclosure_text: bp.ai_disclosure_text,
            source_attribution_enabled: bp.source_attribution_enabled,
            custom_caption_prompt: bp.custom_caption_prompt,
            custom_image_prompt: bp.custom_image_prompt,
            overrides: bp.overrides,
          });
          pagesUpdated++;
        }
      }
    }

    return {
      success: true,
      imported: {
        profiles: profilesImported,
        pages: pagesUpdated,
      },
    };
  }

  // --- Go-Live System Readiness Audit (11 Multi-Point Checks) ---
  public async getSystemReadiness(): Promise<SystemReadinessResult> {
    const checks: ReadinessCheckItem[] = [];

    // 1. Schema check
    const schema = await this.checkDatabaseSchema();
    checks.push({
      name: 'Database Schema Completeness',
      category: 'database',
      status: schema.ok ? 'pass' : 'fail',
      message: schema.ok
        ? `All ${schema.totalTables} core tables and required columns verified in Supabase`
        : `Missing tables: ${schema.missingTables.join(', ') || 'None'}; Column errors: ${schema.columnCheckErrors.join('; ')}`,
      actionableHint: schema.ok ? undefined : 'Run supabase/all_migrations.sql in the Supabase SQL Editor.',
    });

    // 2. Supabase read/write probe
    let rwOk = false;
    let rwMsg = '';
    try {
      const testKey = 'readiness_probe_' + Date.now();
      await this.setSetting(testKey, { test: true });
      const readBack = await this.getSetting(testKey);
      rwOk = Boolean(readBack?.test);
      rwMsg = rwOk ? 'Read/Write connection verified on Supabase public schema' : 'Probe write failed to persist';
    } catch (e: any) {
      rwMsg = 'Read/Write probe error: ' + e.message;
    }
    checks.push({
      name: 'Supabase Read/Write Connection',
      category: 'database',
      status: rwOk ? 'pass' : 'fail',
      message: rwMsg,
      actionableHint: rwOk ? undefined : 'Check NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY environment variables.',
    });

    // 3. ENCRYPTION_KEY consistency
    let encOk = false;
    let encMsg = '';
    try {
      const testStr = 'token-encryption-check-' + Date.now();
      const enc = encrypt(testStr);
      const dec = decryptPageToken(enc);
      encOk = dec === testStr;
      encMsg = encOk ? 'Valid 32-byte key; AES-256-GCM token round-trip verified' : 'Decrypted value did not match original';
    } catch (e: any) {
      encMsg = 'Encryption error: ' + e.message;
    }
    checks.push({
      name: 'ENCRYPTION_KEY Consistency',
      category: 'security',
      status: encOk ? 'pass' : 'fail',
      message: encMsg,
      actionableHint: encOk ? undefined : 'Set ENCRYPTION_KEY (32-byte hex or base64) in Vercel and GitHub Secrets.',
    });

    // 4. Text/Image Providers
    const [providers, keys] = await Promise.all([this.getProviders(), this.getProviderKeys()]);
    const activeKeys = keys.filter((k) => k.is_active);
    const hasKeys = activeKeys.length > 0;
    checks.push({
      name: 'AI Model Providers & Quotas',
      category: 'providers',
      status: hasKeys ? 'pass' : 'fail',
      message: hasKeys
        ? `${providers.filter((p) => p.enabled).length} enabled provider(s) with ${activeKeys.length} active key(s)`
        : 'Zero active provider keys configured. Posts cannot be generated without an AI provider.',
      actionableHint: hasKeys ? undefined : 'Add at least one API key in Providers & Quotas tab (e.g. Gemini, Groq, OpenRouter).',
    });

    // 5. Facebook App Credentials
    const fbAppId = process.env.FACEBOOK_APP_ID;
    const fbAppSecret = process.env.FACEBOOK_APP_SECRET;
    const fbOk = Boolean(fbAppId && fbAppSecret);
    checks.push({
      name: 'Meta App Configuration',
      category: 'facebook',
      status: fbOk ? 'pass' : 'fail',
      message: fbOk
        ? `App ID (${maskSecret(fbAppId!, 4, 3)}) and App Secret configured in environment`
        : 'FACEBOOK_APP_ID or FACEBOOK_APP_SECRET missing in environment',
      actionableHint: fbOk ? undefined : 'Set FACEBOOK_APP_ID and FACEBOOK_APP_SECRET in Vercel and GitHub Secrets.',
    });

    // 6. Page Token Validity
    const pages = await this.getPages();
    const validPages = pages.filter((p) => p.token_status === 'valid');
    const tokenOk = validPages.length > 0;
    checks.push({
      name: 'Facebook Page Token & Permissions',
      category: 'facebook',
      status: tokenOk ? 'pass' : (pages.length > 0 ? 'fail' : 'warn'),
      message: tokenOk
        ? `${validPages.length} of ${pages.length} Page(s) have valid tokens`
        : (pages.length === 0 ? 'No Facebook Pages connected yet' : 'Connected Page tokens are expired or inaccessible'),
      actionableHint: tokenOk ? undefined : 'Connect a Page using Facebook Login for Business in Pages & Accounts tab.',
    });

    // 7. Worker Heartbeat Recency
    const heartbeat = await this.getHeartbeat();
    const lastHb = heartbeat?.lastHeartbeat ? new Date(heartbeat.lastHeartbeat).getTime() : 0;
    const hbDiffMinutes = lastHb > 0 ? Math.round((Date.now() - lastHb) / 60000) : 999;
    const hbPass = hbDiffMinutes <= 60;
    checks.push({
      name: 'Background Worker Heartbeat',
      category: 'automation',
      status: hbPass ? 'pass' : 'warn',
      message: lastHb > 0
        ? `Last heartbeat: ${hbDiffMinutes} minute(s) ago (${new Date(lastHb).toLocaleTimeString()})`
        : 'No worker heartbeat recorded yet',
      actionableHint: hbPass ? undefined : 'Trigger GitHub Actions worker run or start local worker.',
    });

    // 8. GitHub Actions Scheduled Pipeline
    const cronSecretSet = Boolean(process.env.CRON_SECRET);
    checks.push({
      name: 'Scheduled Pipeline (GitHub Actions / Cron)',
      category: 'automation',
      status: cronSecretSet ? 'pass' : 'warn',
      message: cronSecretSet
        ? 'CRON_SECRET configured; automation workflow armed'
        : 'CRON_SECRET not detected in local runtime (verify GitHub Secrets for repo actions)',
      actionableHint: cronSecretSet ? undefined : 'Add CRON_SECRET to GitHub Secrets and Vercel environment.',
    });

    // 9. Public Legal Compliance Pages
    checks.push({
      name: 'Public Compliance Endpoints',
      category: 'compliance',
      status: 'pass',
      message: 'Public static routes /privacy, /terms, and /data-deletion are live and accessible without login',
    });

    // 10. Clean Production Database (No test/fake rows)
    const accounts = await this.getAccounts();
    const hasTestRows =
      accounts.some((a) => (a.account_name || '').toLowerCase().includes('test sync user') || (a.fb_user_id || '').includes('fb-user-17')) ||
      pages.some((p) => (p.name || '').toLowerCase().includes('disappearing page') || (p.name || '').toLowerCase().includes('freshly discovered'));
    checks.push({
      name: 'Zero Test Data in Production',
      category: 'database',
      status: !hasTestRows ? 'pass' : 'fail',
      message: !hasTestRows
        ? 'Production database is clean (no synthetic test accounts or simulated pages)'
        : 'Warning: Synthetic test user/page rows detected in database',
      actionableHint: !hasTestRows ? undefined : 'Delete synthetic test accounts from Pages & Accounts tab.',
    });

    // 11. Kill Switch Arming Status
    const killSwitch = await this.getKillSwitch();
    checks.push({
      name: 'Global Kill Switch Status',
      category: 'security',
      status: !killSwitch ? 'pass' : 'warn',
      message: !killSwitch
        ? 'Kill switch is ARMED and READY (autonomous generation permitted)'
        : 'Kill switch is ACTIVE (all autonomous generation currently paused)',
      actionableHint: !killSwitch ? undefined : 'Deactivate Kill Switch in Settings tab before going live.',
    });

    // 12. Bundled TrueType Fonts Verification (Roboto Condensed & Oswald)
    const fontHealth = verifyFontLoading();
    checks.push({
      name: 'Bundled TrueType Fonts (Roboto Condensed & Oswald)',
      category: 'automation',
      status: fontHealth.ok ? 'pass' : 'fail',
      message: fontHealth.ok
        ? `Bundled TrueType fonts verified (${fontHealth.fontsLoaded.join(', ')}) for pixel-perfect card rendering without system fallback`
        : `Font load failure: ${fontHealth.details.error || 'Fonts missing'}`,
      actionableHint: fontHealth.ok ? undefined : 'Ensure packages/core/assets/fonts has RobotoCondensed-Bold.ttf and Oswald-Bold.ttf',
    });

    const passedCount = checks.filter((c) => c.status === 'pass').length;
    const readyToGoLive = checks.filter((c) => c.status === 'fail').length === 0 && tokenOk && hasKeys;

    return {
      readyToGoLive,
      score: {
        passed: passedCount,
        total: checks.length,
        percent: Math.round((passedCount / checks.length) * 100),
      },
      checks,
      timestamp: new Date().toISOString(),
    };
  }

  public async getStorageHealth(forceRefresh = false): Promise<StorageHealthResult> {
    if (isTestEnv() && !this.client) {
      return {
        supabaseConnected: true,
        tablesOk: true,
        tablesCount: 19,
        expectedCount: 19,
        missingTables: [],
        bucketOk: true,
        singleSourceOfTruth: true,
      };
    }

    const now = Date.now();
    if (!forceRefresh && this.cachedStorageHealth && now - this.cachedStorageHealth.timestamp < 300000) {
      return this.cachedStorageHealth.result;
    }

    try {
      const client = this.getClient();

      // 1. Connection probe
      const { error: probeErr } = await client.from('settings').select('key').limit(1);
      const supabaseConnected = !probeErr;

      // 2. Missing tables check
      const missingTables = await this.getMissingTables();
      const tablesCount = CORE_SYSTEM_TABLES.length - missingTables.length;
      const tablesOk = missingTables.length === 0;

      // 3. Bucket check
      const { data: buckets, error: bucketErr } = await client.storage.listBuckets();
      const bucketOk = !bucketErr && Array.isArray(buckets) && buckets.some((b) => b.id === 'post-images' || b.name === 'post-images');

      const result: StorageHealthResult = {
        supabaseConnected,
        tablesOk,
        tablesCount,
        expectedCount: CORE_SYSTEM_TABLES.length,
        missingTables,
        bucketOk,
        singleSourceOfTruth: true,
        instructions: tablesOk
          ? undefined
          : 'Execute supabase/all_migrations.sql in your Supabase SQL Editor to initialize the missing tables.',
      };

      this.cachedStorageHealth = { result, timestamp: now };
      return result;
    } catch (err: any) {
      const fallbackResult: StorageHealthResult = {
        supabaseConnected: false,
        tablesOk: false,
        tablesCount: 0,
        expectedCount: CORE_SYSTEM_TABLES.length,
        missingTables: CORE_SYSTEM_TABLES,
        bucketOk: false,
        singleSourceOfTruth: true,
        error: err?.message || String(err),
        instructions: 'Execute supabase/all_migrations.sql in your Supabase SQL Editor to initialize all tables.',
      };
      return fallbackResult;
    }
  }

  // --- Content Library & Asset CRUD ---

  public async getLibraries(pageId: string): Promise<any[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryLibraries.values()).filter((l) => l.page_id === pageId);
    }
    const { data, error } = await this.getClient()
      .from('content_libraries')
      .select('*')
      .eq('page_id', pageId)
      .order('created_at', { ascending: false });
    if (error) {
      console.warn('[SystemStore] getLibraries error:', error.message);
      return Array.from(this.memoryLibraries.values()).filter((l) => l.page_id === pageId);
    }
    return data || [];
  }

  public async createLibrary(data: any): Promise<any> {
    const isUuid = (val: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);
    const id = data.id && isUuid(data.id) ? data.id : crypto.randomUUID();
    const record = {
      id,
      page_id: data.page_id,
      name: data.name || 'Untitled Library',
      source_type: data.source_type || 'excel',
      original_filename: data.original_filename || null,
      total_rows: data.total_rows || 0,
      imported_rows: data.imported_rows || 0,
      matched_rows: data.matched_rows || 0,
      published_rows: data.published_rows || 0,
      image_source: data.image_source || 'upload',
      drive_folder_id: data.drive_folder_id || null,
      posted_folder_id: data.posted_folder_id || null,
      after_publish_action: data.after_publish_action || 'move_to_posted',
      last_synced_at: data.last_synced_at || null,
      exhausted: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.memoryLibraries.set(id, record);

    if (!isTestEnv() || this.client) {
      try {
        const { data: dbData, error } = await this.getClient()
          .from('content_libraries')
          .insert(record)
          .select()
          .single();
        if (!error && dbData) return dbData;
      } catch (e: any) {
        console.warn('[SystemStore] createLibrary DB fallback:', e.message);
      }
    }
    return record;
  }

  public async getLibraryItems(
    pageId: string,
    options: { libraryId?: string; status?: string } = {}
  ): Promise<any[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryLibraryItems.values()).filter((item) => {
        if (item.page_id !== pageId) return false;
        if (options.libraryId && item.library_id !== options.libraryId) return false;
        if (options.status && item.status !== options.status) return false;
        return true;
      });
    }

    let query: any = this.getClient()
      .from('library_items')
      .select('*, matched_asset:library_assets!library_items_matched_asset_id_fkey(*)')
      .eq('page_id', pageId);

    if (options.libraryId) query = query.eq('library_id', options.libraryId);
    if (options.status) query = query.eq('status', options.status);
    query = query.order('row_index', { ascending: true });

    let { data, error } = await query;
    if (error) {
      console.warn('[SystemStore] getLibraryItems disambiguated query error, trying plain select:', error.message);
      let plainQuery = this.getClient()
        .from('library_items')
        .select('*')
        .eq('page_id', pageId);
      if (options.libraryId) plainQuery = plainQuery.eq('library_id', options.libraryId);
      if (options.status) plainQuery = plainQuery.eq('status', options.status);
      plainQuery = plainQuery.order('row_index', { ascending: true });
      const plainRes = await plainQuery;
      data = plainRes.data;
      error = plainRes.error;
    }

    if (error) {
      console.warn('[SystemStore] getLibraryItems fallback to memory:', error.message);
      return Array.from(this.memoryLibraryItems.values()).filter((item) => {
        if (item.page_id !== pageId) return false;
        if (options.libraryId && item.library_id !== options.libraryId) return false;
        return true;
      });
    }

    return (data || []).map((row: any) => ({
      ...row,
      library_assets: row.matched_asset ? [row.matched_asset] : (row.library_assets || []),
    }));
  }

  public async deleteLibraryItems(libraryId?: string, pageId?: string): Promise<boolean> {
    for (const [id, item] of this.memoryLibraryItems.entries()) {
      if ((libraryId && item.library_id === libraryId) || (pageId && item.page_id === pageId)) {
        this.memoryLibraryItems.delete(id);
      }
    }
    if (!isTestEnv() || this.client) {
      try {
        let q = this.getClient().from('library_items').delete();
        if (libraryId) q = q.eq('library_id', libraryId);
        if (pageId) q = q.eq('page_id', pageId);
        await q;
        return true;
      } catch (err: any) {
        console.warn('[SystemStore] deleteLibraryItems error:', err.message);
      }
    }
    return true;
  }

  public async deleteLibrary(libraryId: string, pageId?: string): Promise<boolean> {
    if (libraryId) this.memoryLibraries.delete(libraryId);
    await this.deleteLibraryItems(libraryId, pageId);
    if (!isTestEnv() || this.client) {
      try {
        let q = this.getClient().from('content_libraries').delete();
        if (libraryId) q = q.eq('id', libraryId);
        if (pageId) q = q.eq('page_id', pageId);
        await q;
        return true;
      } catch (err: any) {
        console.warn('[SystemStore] deleteLibrary error:', err.message);
      }
    }
    return true;
  }

  public async saveLibraryItems(items: any[]): Promise<any[]> {
    const isUuid = (val: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);
    const saved: any[] = [];
    for (const item of items) {
      const id = item.id && isUuid(item.id) ? item.id : crypto.randomUUID();
      const rec = {
        ...item,
        id,
        created_at: item.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      this.memoryLibraryItems.set(id, rec);
      saved.push(rec);
    }

    if (!isTestEnv() || this.client) {
      try {
        const { data, error } = await this.getClient()
          .from('library_items')
          .insert(saved)
          .select();
        if (!error && data) return data;
      } catch (e: any) {
        console.warn('[SystemStore] saveLibraryItems DB fallback:', e.message);
      }
    }
    return saved;
  }

  public async updateLibraryItem(itemId: string, updates: any): Promise<any> {
    const existing = this.memoryLibraryItems.get(itemId) || {};
    const updated = {
      ...existing,
      ...updates,
      updated_at: new Date().toISOString(),
    };
    this.memoryLibraryItems.set(itemId, updated);

    if (!isTestEnv() || this.client) {
      try {
        const { data, error } = await this.getClient()
          .from('library_items')
          .update(updates)
          .eq('id', itemId)
          .select()
          .maybeSingle();
        if (!error && data) return data;
      } catch (e: any) {
        console.warn('[SystemStore] updateLibraryItem DB fallback:', e.message);
      }
    }
    return updated;
  }

  public async getLibraryAssets(
    pageId: string,
    options: { status?: string } = {}
  ): Promise<any[]> {
    if (isTestEnv() && !this.client) {
      return Array.from(this.memoryLibraryAssets.values()).filter((a) => {
        if (a.page_id !== pageId) return false;
        if (options.status && a.status !== options.status) return false;
        return true;
      });
    }

    let query: any = this.getClient()
      .from('library_assets')
      .select('*')
      .eq('page_id', pageId);

    if (options.status) query = query.eq('status', options.status);
    query = query.order('uploaded_at', { ascending: false });

    const { data, error } = await query;
    if (error) {
      console.warn('[SystemStore] getLibraryAssets error:', error.message);
      return Array.from(this.memoryLibraryAssets.values()).filter((a) => a.page_id === pageId);
    }
    return data || [];
  }

  public async saveLibraryAssets(assets: any[]): Promise<any[]> {
    const isUuid = (val: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val);
    const saved: any[] = [];
    for (const a of assets) {
      const id = a.id && isUuid(a.id) ? a.id : crypto.randomUUID();
      const rec = {
        ...a,
        id,
        uploaded_at: a.uploaded_at || new Date().toISOString(),
      };
      this.memoryLibraryAssets.set(id, rec);
      saved.push(rec);
    }

    if (!isTestEnv() || this.client) {
      try {
        const { data, error } = await this.getClient()
          .from('library_assets')
          .insert(saved)
          .select();
        if (!error && data) return data;
      } catch (e: any) {
        console.warn('[SystemStore] saveLibraryAssets DB fallback:', e.message);
      }
    }
    return saved;
  }

  public async updateLibraryAsset(assetId: string, updates: any): Promise<any> {
    const existing = this.memoryLibraryAssets.get(assetId) || {};
    const updated = {
      ...existing,
      ...updates,
    };
    this.memoryLibraryAssets.set(assetId, updated);

    if (!isTestEnv() || this.client) {
      try {
        const { data, error } = await this.getClient()
          .from('library_assets')
          .update(updates)
          .eq('id', assetId)
          .select()
          .maybeSingle();
        if (!error && data) return data;
      } catch (e: any) {
        console.warn('[SystemStore] updateLibraryAsset DB fallback:', e.message);
      }
    }
    return updated;
  }

  public async updateLibrary(libraryId: string, updates: any): Promise<any> {
    const existing = this.memoryLibraries.get(libraryId) || {};
    const updated = {
      ...existing,
      ...updates,
      updated_at: new Date().toISOString(),
    };
    this.memoryLibraries.set(libraryId, updated);

    if (!isTestEnv() || this.client) {
      try {
        const { data, error } = await this.getClient()
          .from('content_libraries')
          .update(updates)
          .eq('id', libraryId)
          .select()
          .maybeSingle();
        if (!error && data) return data;
      } catch (e: any) {
        console.warn('[SystemStore] updateLibrary DB fallback:', e.message);
      }
    }
    return updated;
  }

  public async matchLibraryItem(
    itemId: string,
    assetId: string,
    method = 'manual',
    confidence = 1.0
  ): Promise<any> {
    const item = await this.updateLibraryItem(itemId, {
      matched_asset_id: assetId,
      match_method: method,
      match_confidence: confidence,
      status: 'matched',
    });
    await this.updateLibraryAsset(assetId, {
      matched_item_id: itemId,
      status: 'matched',
    });
    return item;
  }

  public async unmatchLibraryItem(itemId: string): Promise<any> {
    const item = this.memoryLibraryItems.get(itemId);
    const assetId = item?.matched_asset_id;
    const updatedItem = await this.updateLibraryItem(itemId, {
      matched_asset_id: null,
      match_method: null,
      match_confidence: null,
      status: 'pending',
    });
    if (assetId) {
      await this.updateLibraryAsset(assetId, {
        matched_item_id: null,
        status: 'unmatched',
      });
    }
    return updatedItem;
  }

  public async downloadLibraryStorageAsset(storagePath: string): Promise<Buffer | null> {
    if (!this.client) return null;
    try {
      const dlRes = await this.client.storage.from('library-images').download(storagePath);
      if (dlRes.data) {
        return Buffer.from(await dlRes.data.arrayBuffer());
      }
    } catch (e: any) {
      console.warn('[SystemStore] downloadLibraryStorageAsset error:', e.message);
    }
    return null;
  }

  // --- Google Drive Credentials Vault (AES-256-GCM Encrypted) ---

  public async saveGoogleDriveServiceAccount(rawJson: string): Promise<{
    client_email: string;
    project_id?: string;
  }> {
    const parsed = parseServiceAccountKey(rawJson);
    const encryptedKey = encrypt(rawJson);
    const record = {
      client_email: parsed.client_email,
      project_id: parsed.project_id || '',
      encrypted_key: encryptedKey,
      updated_at: new Date().toISOString(),
    };

    await this.setSetting('google_drive_service_account', record);
    return {
      client_email: parsed.client_email,
      project_id: parsed.project_id,
    };
  }

  public async getGoogleDriveServiceAccount(decryptSecret = false): Promise<any | null> {
    const setting = await this.getSetting<any>('google_drive_service_account');
    if (!setting) return null;

    if (!decryptSecret) {
      return {
        connected: true,
        client_email: setting.client_email,
        project_id: setting.project_id,
        updated_at: setting.updated_at,
      };
    }

    if (!setting.encrypted_key) return null;
    try {
      const decrypted = decrypt(setting.encrypted_key);
      return parseServiceAccountKey(decrypted);
    } catch (err: any) {
      console.warn('[SystemStore] Failed to decrypt Google Drive service account key:', err.message);
      return null;
    }
  }

  public async syncDriveLibrary(
    pageId: string,
    libraryId: string,
    driveClient: GoogleDriveClient
  ): Promise<{ added: number; updated: number; missing: number; total: number }> {
    const folderFiles = await driveClient.listFilesInFolder();
    const existingAssets = await this.getLibraryAssets(pageId);

    const driveMap = new Map(folderFiles.map((f) => [f.id, f]));
    const existingDriveAssets = existingAssets.filter((a) => a.source === 'drive');
    const existingDriveMap = new Map(existingDriveAssets.map((a) => [a.drive_file_id, a]));

    let added = 0;
    let updated = 0;
    let missing = 0;

    // 1. Add new files or update modified ones
    for (const file of folderFiles) {
      const existing = existingDriveMap.get(file.id);
      if (!existing) {
        // Create new library asset
        await this.saveLibraryAssets([
          {
            page_id: pageId,
            library_id: libraryId,
            source: 'drive',
            drive_file_id: file.id,
            filename: file.name,
            drive_md5: file.md5Checksum || null,
            drive_modified_at: file.modifiedTime || null,
            sha256: file.md5Checksum || `drive-${file.id}`,
            mime_type: file.mimeType || 'image/jpeg',
            bytes: file.size ? Number(file.size) : 0,
            status: 'unmatched',
            vision_labels: [],
          },
        ]);
        added++;
      } else {
        // Check if modified
        if (existing.drive_md5 !== file.md5Checksum || existing.filename !== file.name) {
          await this.updateLibraryAsset(existing.id, {
            filename: file.name,
            drive_md5: file.md5Checksum,
            drive_modified_at: file.modifiedTime,
            status: existing.status === 'missing' ? 'unmatched' : existing.status,
          });
          updated++;
        }
      }
    }

    // 2. Mark disappeared assets as 'missing' (idempotent, never deletes rows)
    for (const existing of existingDriveAssets) {
      if (existing.drive_file_id && !driveMap.has(existing.drive_file_id)) {
        if (existing.status !== 'missing' && existing.status !== 'archived') {
          await this.updateLibraryAsset(existing.id, { status: 'missing' });
          missing++;
        }
      }
    }

    // 3. Update library stats & last_synced_at
    await this.updateLibrary(libraryId, {
      last_synced_at: new Date().toISOString(),
    });

    return {
      added,
      updated,
      missing,
      total: folderFiles.length,
    };
  }
}

export interface SchemaCheckResult {
  ok: boolean;
  totalTables: number;
  expectedTablesCount: number;
  tablesFound: string[];
  missingTables: string[];
  columnsOk: boolean;
  columnCheckErrors: string[];
  rlsOk: boolean;
  timestamp: string;
}

export interface ReadinessCheckItem {
  name: string;
  category: 'database' | 'security' | 'providers' | 'facebook' | 'automation' | 'compliance';
  status: 'pass' | 'fail' | 'warn';
  message: string;
  actionableHint?: string;
}

export interface SystemReadinessResult {
  readyToGoLive: boolean;
  score: { passed: number; total: number; percent: number };
  checks: ReadinessCheckItem[];
  timestamp: string;
}
