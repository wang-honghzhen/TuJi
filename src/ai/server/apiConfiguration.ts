import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEEPSEEK_MODELS, DEFAULT_PROVIDER, type ModelSelection, type ProviderConfig } from '../domain';
import { validateProviderConfig } from './providers';
import { DomainError, requireValue } from './errors';
import type { Repository } from './repository';
import { connectionOrigin, DEFAULT_WEB_BASE_URL, officialDeepSeek, usableCredential } from '../webAccess';
import type { WebConnection } from './webTools';
import { parseAttachmentLimits, type AttachmentLimits } from '../attachments';

export const CURRENT_API_CONFIG_VERSION = 1;
export type ApiConfigMigrator = (data: Record<string, unknown>) => Record<string, unknown>;
/** Sequential migrators keyed by source version (e.g. `1` migrates v1 -> v2). */
export const API_CONFIG_MIGRATORS: Readonly<Record<number, ApiConfigMigrator>> = {};

type Connection = Omit<Partial<ProviderConfig>, 'apiFamily'> & { apiFamily?: ProviderConfig['apiFamily'] | null; apiKey?: string };
interface WebConfiguration { enabled: boolean; provider?: 'deepseek'; baseUrl?: string; apiKey?: string; timeoutMs?: number }
interface Configuration { version: number; execution: Connection; summary: Connection | null; webSearch: WebConfiguration; attachments?: AttachmentLimits; credentialRevision?: string }
interface BoundCredential { key: string; origin: string }
interface StoredCredentials {
  execution?: BoundCredential;
  webSearch?: BoundCredential;
  fallbackExecution?: BoundCredential;
  fallbackWebSearch?: BoundCredential;
  legacy?: string;
}
const credentialPrefix = 'TUJI-CRED-V2:';
export const EMPTY_CREDENTIALS = credentialPrefix + '{}';
const validRevision = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const fields = ['protocol','baseUrl','model','contextWindow','maxInputTokens','maxOutputTokens','supportsTools','timeoutMs','apiFamily','thinkingEffort',
  'idleTimeoutMs','chatTokenLimit','includeUsage','includeEncryptedReasoning','toolCallProtocol','stream','maxResponseBytes','apiKey','supportsVision','visionModels'];
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new DomainError('API 配置文件格式无效，请检查 execution、summary 和 webSearch；密钥不会显示在错误中。', 'API_CONFIG_INVALID');

export function migrateApiConfigObject(
  raw: Record<string, unknown>,
  migrators: Readonly<Record<number, ApiConfigMigrator>> = API_CONFIG_MIGRATORS,
  targetVersion = CURRENT_API_CONFIG_VERSION,
): { data: Record<string, unknown>; migratedFrom?: number } {
  const version = raw.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw invalid();
  }
  if (version > targetVersion) {
    throw new DomainError(
      `API 配置文件版本（v${version}）高于当前应用支持的版本（v${targetVersion}），请升级图记到最新版本后再打开。`,
      'API_CONFIG_NEWER_VERSION',
    );
  }
  if (version === targetVersion) return { data: raw };
  let current: Record<string, unknown> = structuredClone(raw);
  for (let v = version; v < targetVersion; v++) {
    const migrate = migrators[v];
    if (!migrate) throw invalid();
    const next = migrate(current);
    if (!object(next) || next.version !== v + 1) throw invalid();
    current = next;
  }
  return { data: current, migratedFrom: version };
}
function key(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length >= 20000 || /[\r\n]/.test(value)) throw invalid();
  return usableCredential(value) ? value : undefined;
}

export function sameConnectionEndpoint(left: string, right: string): boolean {
  return !!connectionOrigin(left) && !!connectionOrigin(right)
    && new URL(left).href.replace(/\/+$/, '') === new URL(right).href.replace(/\/+$/, '');
}

export function isLegacyCredential(value: string): boolean { return !!value && !value.startsWith(credentialPrefix); }

function readBundle(value: string) {
  let bundle: unknown;
  try { bundle = JSON.parse(value.slice(credentialPrefix.length)); } catch { /* Reject malformed data below. */ }
  if (!object(bundle)) throw new DomainError('系统凭据存储返回无效凭据', 'CREDENTIAL_STORAGE_FAILED');
  return bundle;
}

function storedCredentials(value: string, revision?: string): { active: StoredCredentials; staged?: boolean } {
  if (!value) return { active: {} };
  const malformed = () => new DomainError('系统凭据存储返回无效凭据', 'CREDENTIAL_STORAGE_FAILED');
  if (isLegacyCredential(value)) {
    if (!usableCredential(value)) throw malformed();
    return { active: revision === undefined ? { legacy: value } : {} };
  }
  const bundle = readBundle(value);
  // Resolve the entire pair at once, even when the old and new origins match.
  let selected = bundle;
  if (bundle.pending !== undefined) {
    if (!object(bundle.pending) || !validRevision(bundle.pending.revision)) throw malformed();
    if (bundle.pending.revision === revision) selected = bundle.pending;
  }
  if (selected.revision !== undefined && !validRevision(selected.revision)) throw malformed();
  if (selected.revision !== revision) return { active: {} };
  const result: StoredCredentials = {};
  for (const slot of ['execution', 'webSearch', 'fallbackExecution', 'fallbackWebSearch'] as const) {
    const entry = selected[slot];
    if (entry === undefined) continue;
    if (!object(entry) || !usableCredential(entry.key) || typeof entry.origin !== 'string' || connectionOrigin(entry.origin) !== entry.origin) throw malformed();
    result[slot] = { key: entry.key, origin: entry.origin };
  }
  return { active: result, staged: bundle.pending !== undefined };
}

function boundKey(binding: BoundCredential | undefined, baseUrl: string): string | undefined {
  return binding && binding.origin === connectionOrigin(baseUrl) ? binding.key : undefined;
}

function executionKey(stored: StoredCredentials, previousUrl: string, baseUrl: string): string {
  return boundKey(stored.execution, baseUrl)
    ?? boundKey(stored.fallbackExecution, baseUrl)
    ?? (sameConnectionEndpoint(previousUrl, baseUrl) ? stored.legacy : undefined)
    ?? '';
}

function webKey(stored: StoredCredentials, baseUrl: string): string | undefined {
  return boundKey(stored.webSearch, baseUrl) ?? boundKey(stored.fallbackWebSearch, baseUrl);
}

export function executionCredential(value: string, previousUrl: string, baseUrl = previousUrl, revision?: string): string {
  return executionKey(storedCredentials(value, revision).active, previousUrl, baseUrl);
}

export function webCredential(value: string, baseUrl: string, revision?: string): string | undefined {
  return webKey(storedCredentials(value, revision).active, baseUrl);
}

function compactCredentials(active: StoredCredentials, revision?: string) {
  return {
    committed: credentialPrefix + JSON.stringify({ revision, ...active }),
    empty: !active.execution && !active.webSearch && !active.fallbackExecution && !active.fallbackWebSearch,
  };
}

export function packCredentials(
  provider: ProviderConfig,
  credential: string,
  webConnection?: WebConnection,
  fallback?: { execution?: { baseUrl: string; credential: string }; webSearch?: WebConnection },
): string | null {
  const bundle: StoredCredentials = {};
  const origin = connectionOrigin(provider.baseUrl);
  if (origin && usableCredential(credential)) bundle.execution = { key: credential, origin };
  const webOrigin = webConnection && connectionOrigin(webConnection.baseUrl);
  if (webOrigin && usableCredential(webConnection.credential)) bundle.webSearch = { key: webConnection.credential, origin: webOrigin };
  const fallbackOrigin = fallback?.execution && connectionOrigin(fallback.execution.baseUrl);
  if (fallbackOrigin && usableCredential(fallback.execution!.credential) && fallbackOrigin !== bundle.execution?.origin) {
    bundle.fallbackExecution = { key: fallback.execution!.credential, origin: fallbackOrigin };
  }
  const fallbackWebOrigin = fallback?.webSearch && connectionOrigin(fallback.webSearch.baseUrl);
  if (fallbackWebOrigin && usableCredential(fallback.webSearch!.credential) && fallbackWebOrigin !== bundle.webSearch?.origin) {
    bundle.fallbackWebSearch = { key: fallback.webSearch!.credential, origin: fallbackWebOrigin };
  }
  return bundle.execution || bundle.webSearch || bundle.fallbackExecution || bundle.fallbackWebSearch
    ? credentialPrefix + JSON.stringify(bundle) : null;
}

const thinkingEfforts = new Set(['none', 'low', 'high', 'max']);

export function parseModelSelection(raw: unknown, provider: ProviderConfig): ModelSelection | undefined {
  if (raw === undefined) return undefined;
  requireValue(object(raw), '模型或思考强度不在可选范围');
  requireValue(Object.keys(raw).every(k => k === 'model' || k === 'thinkingEffort'), '模型选择包含未允许的字段');
  const allowedModels = [provider.model, ...(provider.apiFamily === 'deepseek' ? DEEPSEEK_MODELS.map(model => model.id) : [])];
  requireValue(typeof raw.model === 'string' && allowedModels.includes(raw.model)
    && typeof raw.thinkingEffort === 'string' && thinkingEfforts.has(raw.thinkingEffort), '模型或思考强度不在可选范围');
  return { model: raw.model as string, thinkingEffort: raw.thinkingEffort as ModelSelection['thinkingEffort'] };
}

export function projectModelSelection(selection?: ModelSelection): Partial<ModelSelection> {
  if (!object(selection)) return {};
  const projected: Partial<ModelSelection> = {};
  if (typeof selection.model === 'string' && selection.model.trim()) projected.model = selection.model;
  if (typeof selection.thinkingEffort === 'string' && thinkingEfforts.has(selection.thinkingEffort)) {
    projected.thinkingEffort = selection.thinkingEffort as ModelSelection['thinkingEffort'];
  }
  return projected;
}

export function effectiveModelProvider(base: ProviderConfig, selection?: ModelSelection): ProviderConfig {
  const projected = projectModelSelection(selection);
  return { ...base, ...projected };
}

export function assertCredentialOrigin(requestProvider: Pick<ProviderConfig, 'baseUrl'>, trustedBaseUrl: string): void {
  const actual = connectionOrigin(requestProvider.baseUrl);
  const expected = connectionOrigin(trustedBaseUrl);
  requireValue(!!actual && actual === expected, '请求目标地址与凭据绑定来源不一致，已拒绝发送凭据。', 'CREDENTIAL_ORIGIN_MISMATCH');
}
/** Section proportions and warning lines are application policy, not API settings. */
export function managedProvider(value: ProviderConfig): ProviderConfig {
  const { workNotesPercent: _notes, contextPresetTokens: _preset, supportsVision: _legacyVision,
    visionModels: _legacyModels, ...provider } = value;
  return provider;
}
function connection(value: unknown): Connection {
  if (!object(value) || Object.keys(value).some(field => !fields.includes(field))) throw invalid();
  key(value.apiKey);
  return value as Connection;
}
function provider(value: Connection): ProviderConfig {
  const { apiKey: _key, ...settings } = value;
  const baseUrl = settings.baseUrl ?? DEFAULT_PROVIDER.baseUrl;
  const apiFamily = settings.apiFamily === null ? undefined : settings.apiFamily
    ?? (officialDeepSeek({ baseUrl, apiFamily: 'deepseek' }) ? 'deepseek' : undefined);
  const contextWindow = settings.contextWindow ?? DEFAULT_PROVIDER.contextWindow;
  const safetyReserve = Number.isSafeInteger(contextWindow) && contextWindow >= 2
    ? Math.min(4096, Math.max(256, Math.ceil(contextWindow * 0.04)))
    : 0;
  const maxSafeOutput = Math.max(1, contextWindow - safetyReserve - 1);
  const boundedDefaultOutput = Number.isSafeInteger(contextWindow) && contextWindow >= 2
    ? Math.min(DEFAULT_PROVIDER.maxOutputTokens, Math.max(1, Math.floor(contextWindow * 0.25)), maxSafeOutput)
    : DEFAULT_PROVIDER.maxOutputTokens;
  const maxOutputTokens = settings.maxOutputTokens ?? boundedDefaultOutput;
  const config = managedProvider({ ...DEFAULT_PROVIDER, ...settings, contextWindow, maxOutputTokens,
    apiFamily, thinkingEffort: settings.thinkingEffort ?? (apiFamily ? DEFAULT_PROVIDER.thinkingEffort : undefined), webSearchEnabled: false });
  validateProviderConfig(config); return config;
}

export function updateExecutionProvider(previous: ProviderConfig, basic: Record<string, unknown>): ProviderConfig {
  const selected = { ...previous, ...basic } as ProviderConfig;
  if (basic.apiFamily === null) delete selected.apiFamily;
  else if (basic.apiFamily === undefined && (selected.baseUrl !== previous.baseUrl || selected.protocol !== previous.protocol)) {
    selected.apiFamily = officialDeepSeek({ baseUrl: selected.baseUrl, apiFamily: 'deepseek' }) ? 'deepseek' : undefined;
  }
  validateProviderConfig(selected);
  return selected;
}

/** File values stay on the host. Only the sanitized execution provider enters SQLite/SSE. */
export class ApiConfiguration {
  private raw = '';
  private value!: Configuration;
  private readonly migrators: Readonly<Record<number, ApiConfigMigrator>>;
  private readonly targetVersion: number;
  constructor(readonly file: string, options: { migrators?: Readonly<Record<number, ApiConfigMigrator>>; targetVersion?: number } = {}) {
    this.migrators = options.migrators ?? API_CONFIG_MIGRATORS;
    this.targetVersion = options.targetVersion ?? CURRENT_API_CONFIG_VERSION;
  }
  private write(raw: string) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try { writeFileSync(temporary, raw, { mode: 0o600, flush: true }); renameSync(temporary, this.file); }
    finally { if (existsSync(temporary)) unlinkSync(temporary); }
  }
  load(previous: ProviderConfig, storedCredential: string, committedRevision?: string | null) {
    if (!existsSync(this.file)) this.write(JSON.stringify({ version: this.targetVersion, execution: { ...managedProvider({ ...previous, webSearchEnabled: undefined, webSearchProvider: undefined }), apiFamily: previous.apiFamily ?? null },
      summary: null, webSearch: { enabled: previous.webSearchEnabled !== false } }, null, 2) + '\n');
    this.raw = readFileSync(this.file, 'utf8');
    let parsed: unknown; try { parsed = JSON.parse(this.raw); } catch { throw invalid(); }
    if (!object(parsed)) throw invalid();
    const { data, migratedFrom } = migrateApiConfigObject(parsed, this.migrators, this.targetVersion);
    if (Object.keys(data).some(k => !['version','execution','summary','webSearch','attachments','credentialRevision'].includes(k))) throw invalid();
    // A process can exit after the config rename but before SQLite COMMIT. Only
    // repair our own in-flight generation, never a standalone or unrelated config.
    let interrupted = false;
    if (committedRevision !== undefined && data.credentialRevision !== committedRevision
      && validRevision(data.credentialRevision) && storedCredential.startsWith(credentialPrefix)) {
      const bundle = readBundle(storedCredential);
      if (object(bundle.pending) && bundle.pending.revision === data.credentialRevision
        && (bundle.revision ?? null) === committedRevision) {
        const prior = bundle.priorSettings;
        if (!object(prior) || !object(prior.execution) || !object(prior.webSearch)
          || 'apiKey' in prior.execution || 'apiKey' in prior.webSearch) throw invalid();
        data.execution = prior.execution;
        data.webSearch = prior.webSearch;
        data.credentialRevision = bundle.revision;
        interrupted = true;
      }
    }
    if (data.credentialRevision !== undefined && !validRevision(data.credentialRevision)) throw invalid();
    // Recreating the config file must not revive an old unversioned key.
    const revision = committedRevision ?? data.credentialRevision;
    if (revision !== undefined && !validRevision(revision)) throw invalid();
    const attachments = parseAttachmentLimits(data.attachments);
    const execution = connection(data.execution), summary = data.summary == null ? null : connection(data.summary);
    const web = data.webSearch ?? { enabled: false };
    if (!object(web) || typeof web.enabled !== 'boolean' || Object.keys(web).some(k => !['enabled', 'provider', 'baseUrl', 'apiKey', 'timeoutMs'].includes(k))
      || (web.provider !== undefined && web.provider !== 'deepseek')
      || (web.timeoutMs !== undefined && (!Number.isSafeInteger(web.timeoutMs) || Number(web.timeoutMs) < 1 || Number(web.timeoutMs) > 60000))) throw invalid();
    key(web.apiKey);
    const webBaseUrl = web.baseUrl ?? DEFAULT_WEB_BASE_URL;
    if (typeof webBaseUrl !== 'string' || !connectionOrigin(webBaseUrl)) throw invalid();
    const selected = { ...provider(execution), webSearchEnabled: web.enabled,
      webSearchProvider: web.provider as 'deepseek' | undefined,
      contextPresetTokens: previous.contextPresetTokens, workNotesPercent: previous.workNotesPercent };
    validateProviderConfig(selected);
    const { active, staged } = storedCredentials(storedCredential, revision);
    const credential = key(execution.apiKey) ?? executionKey(active, previous.baseUrl, selected.baseUrl);
    const webConnection: WebConnection = { baseUrl: webBaseUrl,
      credential: key(web.apiKey) ?? webKey(active, webBaseUrl), timeoutMs: Number(web.timeoutMs ?? 60000) };
    let summaryConnection: Repository['summaryConnection'];
    if (summary) {
      // An independent connection must name its destination; never inherit credentials across endpoints.
      if (!summary.baseUrl || !summary.model || !summary.protocol) throw invalid();
      const summaryProvider = provider(summary);
      const same = sameConnectionEndpoint(summaryProvider.baseUrl, selected.baseUrl);
      const apiKey = key(summary.apiKey);
      if (!apiKey && !same) throw new DomainError('独立摘要 API 地址需要单独填写 apiKey。', 'SUMMARY_CREDENTIAL_REQUIRED');
      summaryConnection = { provider: summaryProvider, credential: apiKey };
    }
    this.value = { version: this.targetVersion, execution, summary, webSearch: web as unknown as WebConfiguration, attachments, credentialRevision: revision };
    if (migratedFrom !== undefined) {
      const backupBase = `${this.file}.v${migratedFrom}.bak`;
      const backupFile = existsSync(backupBase) ? `${backupBase}.${Date.now()}` : backupBase;
      writeFileSync(backupFile, this.raw, { mode: 0o600 });
    }
    if (migratedFrom !== undefined || interrupted) {
      this.assertUnchanged();
      const upgradedRaw = JSON.stringify(data, null, 2) + '\n';
      try { this.write(upgradedRaw); }
      catch (error) {
        if (interrupted) throw new DomainError('未能恢复上次模型设置，已保留加密凭据。', 'API_CONFIG_RESTORE_FAILED', 500);
        throw error;
      }
      this.raw = upgradedRaw;
    }
    return { provider: selected, credential, summaryConnection, webConnection, attachments,
      credentialCleanup: staged ? compactCredentials(active, revision) : undefined };
  }
  private assertUnchanged() {
    if (readFileSync(this.file, 'utf8') !== this.raw)
      throw new DomainError('API 配置文件已在外部修改，请重启应用读取后再保存界面设置。', 'API_CONFIG_CHANGED');
  }

  executionSettings(basic: Record<string, unknown>, current: ProviderConfig): ProviderConfig {
    this.assertUnchanged();
    const selected = updateExecutionProvider(current, basic);
    const summary = this.value.summary;
    if (summary && !key(summary.apiKey) && !sameConnectionEndpoint(summary.baseUrl!, selected.baseUrl))
      throw new DomainError('切换模型前，请先在配置文件中填写独立的 summary.apiKey。', 'SUMMARY_CREDENTIAL_REQUIRED');
    return selected;
  }
  /** Only the random revision is written to api-config.json. Both slots and the rollback copy stay encrypted. */
  stageCredentials(previous: string | null, previousUrl: string, next: string | null) {
    const { active: current } = storedCredentials(previous ?? '', this.value.credentialRevision);
    const { apiKey: executionKey, ...execution } = this.value.execution;
    const { apiKey: webKey, ...webSearch } = this.value.webSearch;
    // An old file-managed key belongs in the encrypted rollback slot. The
    // recovery settings can then be written without copying keys into JSON.
    const oldExecution = key(executionKey) ?? current.legacy;
    if (oldExecution) {
      const origin = connectionOrigin(previousUrl);
      if (!origin) throw invalid();
      current.execution = { key: oldExecution, origin };
      delete current.legacy;
    }
    const oldWeb = key(webKey);
    if (oldWeb) {
      const origin = connectionOrigin(webSearch.baseUrl ?? DEFAULT_WEB_BASE_URL);
      if (!origin) throw invalid();
      current.webSearch = { key: oldWeb, origin };
    }
    const revision = randomUUID();
    const { active: incoming } = storedCredentials(next ?? '');
    const pending = { revision, ...incoming };
    const active = { revision: this.value.credentialRevision, ...current };
    return {
      revision,
      staged: credentialPrefix + JSON.stringify({ ...active, pending, priorSettings: { execution, webSearch } }),
      ...compactCredentials(incoming, revision),
      rollback: credentialPrefix + JSON.stringify(active),
    };
  }
  saveExecution(selected: ProviderConfig, webConnection: WebConnection, clearFileCredentials: boolean,
    credentialRevision = this.value.credentialRevision): () => void {
    this.assertUnchanged();
    const previous = this.raw, oldValue = this.value;
    const { webSearchEnabled, webSearchProvider, ...settings } = managedProvider(selected);
    const execution: Connection = { ...settings, apiFamily: settings.apiFamily ?? null };
    const webSearch: WebConfiguration = { ...this.value.webSearch, enabled: webSearchEnabled !== false,
      provider: webSearchProvider, baseUrl: webConnection.baseUrl, timeoutMs: webConnection.timeoutMs };
    if (clearFileCredentials) delete webSearch.apiKey;
    else if (this.value.execution.apiKey !== undefined) execution.apiKey = this.value.execution.apiKey;
    const next = { ...this.value, execution, webSearch, credentialRevision };
    const raw = JSON.stringify(next, null, 2) + '\n';
    this.write(raw); this.raw = raw; this.value = next;
    return () => { this.write(previous); this.raw = previous; this.value = oldValue; };
  }
}

export function summaryConnection(repo: Repository, selection?: ModelSelection) {
  const independent = repo.summaryConnection;
  if (!independent) {
    const provider = effectiveModelProvider(repo.state.provider, selection);
    assertCredentialOrigin(provider, repo.state.provider.baseUrl);
    return { provider, credential: repo.credential };
  }
  const same = sameConnectionEndpoint(independent.provider.baseUrl, repo.state.provider.baseUrl);
  if (!independent.credential && !same) throw new DomainError('摘要模型需要独立 API 密钥，请更新配置文件。', 'SUMMARY_CREDENTIAL_REQUIRED');
  if (!independent.credential) assertCredentialOrigin(independent.provider, repo.state.provider.baseUrl);
  return { provider: independent.provider, credential: independent.credential ?? repo.credential };
}
