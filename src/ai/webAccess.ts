import type { AppSnapshot, ProtocolMessage, Task } from './domain';

export const DEFAULT_WEB_BASE_URL = 'https://api.deepseek.com/v1/tools';

export function connectionOrigin(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url.origin;
  } catch { /* Invalid connection address. */ }
}

export function usableCredential(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length < 20000 && !/[\r\n]/.test(value);
}

export function webConnectionHasCredential(connection?: { baseUrl: string; credential?: string }): boolean {
  return !!connection && !!connectionOrigin(connection.baseUrl) && usableCredential(connection.credential);
}

export function officialDeepSeek(config: { apiFamily?: string; baseUrl: string }): boolean {
  try {
    const url = new URL(config.baseUrl);
    return config.apiFamily === 'deepseek' && url.origin === 'https://api.deepseek.com'
      && !url.username && !url.password && !url.search && !url.hash
      && ['', '/v1'].includes(url.pathname.replace(/\/+$/, ''));
  } catch { return false; }
}
export function officialOpenAI(config: { apiFamily?: string; baseUrl: string; protocol?: 'responses' | 'chat-completions' }): boolean {
  try {
    const url = new URL(config.baseUrl);
    if (config.apiFamily === 'deepseek' || url.origin !== 'https://api.openai.com'
      || url.username || url.password || url.search || url.hash) return false;
    const path = url.pathname.replace(/\/+$/, '');
    if (['', '/v1'].includes(path)) return true;
    if (config.protocol === 'responses') return ['/responses', '/v1/responses'].includes(path);
    if (config.protocol === 'chat-completions') return ['/chat/completions', '/v1/chat/completions'].includes(path);
    return ['/responses', '/v1/responses', '/chat/completions', '/v1/chat/completions'].includes(path);
  } catch { return false; }
}
export function webCapabilityAvailable(config: { apiFamily?: string; baseUrl: string; supportsTools: boolean },
  executionCredentialConfigured: boolean, independentWebCredentialConfigured: boolean): boolean {
  return config.supportsTools === true && (independentWebCredentialConfigured || (executionCredentialConfigured && officialDeepSeek(config)));
}

export function resolveWebSearchAllowed(state: Pick<AppSnapshot, 'provider' | 'webCapabilityAvailable'>, requested?: boolean): boolean {
  return state.webCapabilityAvailable === true && (requested ?? state.provider.webSearchEnabled !== false);
}

export function webSearchRestriction(state: AppSnapshot, task: Pick<Task, 'webSearchAllowed'>): ProtocolMessage | undefined {
  if (state.webCapabilityAvailable === true && !resolveWebSearchAllowed(state, task.webSearchAllowed)) {
    return { role: 'user', content: '本轮用户已关闭联网搜索。请仅基于本地画布、资料与已有知识回答，不得调用 web_search 或 web_fetch。' };
  }
}
export function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || Array.from(value).length > 8192 || /[\u0000-\u0020\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password) return url.href;
  } catch { /* Not an external web URL. */ }
}
