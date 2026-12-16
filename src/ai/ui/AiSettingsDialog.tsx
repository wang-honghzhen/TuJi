import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Info, Keyboard, Network, Palette, Volume2 } from 'lucide-react';
import { useAiStore } from '../client';
import { DEFAULT_PROVIDER, type ConnectionTestResult, type ProviderConfig, type ThinkingEffort } from '../domain';
import { CONTEXT_PRESETS, DEFAULT_CONTEXT_PRESET, type ContextPresetTokens } from '../contextCapacity';
import { connectionOrigin, DEFAULT_WEB_BASE_URL, officialDeepSeek, officialOpenAI, webCapabilityAvailable } from '../webAccess';
import { AiError, useAction } from './common';
import { AiCredentialInput } from './AiCredentialInput';
import { ShortcutReference } from './ShortcutReference';
import { UiSoundSettings } from '@/new/components/UiSoundSettings';
import { CanvasBackgroundSettings } from '@/new/components/CanvasBackgroundSettings';
import { AppUpdateSettings } from '@/new/components/AppUpdateSettings';
import { hasVisibleUpdate, useUpdateState } from '@/desktop/updaterClient';
import { useNewUiStore } from '@/new/newUiStore';

const tabs = [
  { id: 'model', label: '模型连接', icon: Network },
  { id: 'personalization', label: '个性化', icon: Palette },
  { id: 'appearance', label: '音效', icon: Volume2 },
  { id: 'shortcuts', label: '快捷键参考', icon: Keyboard },
  { id: 'about', label: '关于与更新', icon: Info },
] as const;
type SettingsTab = typeof tabs[number]['id'];
const modelPresets = [
  { label: 'DeepSeek', baseUrl: DEFAULT_PROVIDER.baseUrl, protocol: DEFAULT_PROVIDER.protocol, apiFamily: 'deepseek', model: DEFAULT_PROVIDER.model },
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', protocol: 'responses', apiFamily: undefined, model: '' },
  { label: '自定义', baseUrl: '', protocol: 'chat-completions', apiFamily: undefined, model: '' },
] as const;

export function AiSettingsDialog() {
  const open = useAiStore(state => state.settingsOpen);
  return open ? <SettingsContent /> : null;
}

function SettingsContent() {
  const snapshot = useAiStore(state => state.snapshot);
  const close = useAiStore(state => state.setSettingsOpen);
  const command = useAiStore(state => state.command);
  const sidebarWidth = useNewUiStore(state => state.leftWidth);
  const updateState = useUpdateState();
  const showUpdateDot = hasVisibleUpdate(updateState);
  const [tab, setTab] = useState<SettingsTab>('model');
  const [provider, setProvider] = useState<ProviderConfig>(snapshot?.provider ?? DEFAULT_PROVIDER);
  const [credential, setCredential] = useState('');
  const [forgetCredential, setForgetCredential] = useState(false);
  const [webBaseUrl, setWebBaseUrl] = useState(snapshot?.webSearchBaseUrl ?? DEFAULT_WEB_BASE_URL);
  const [webCredential, setWebCredential] = useState('');
  const [forgetWebCredential, setForgetWebCredential] = useState(false);
  const [notice, setNotice] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult>();
  const page = useRef<HTMLElement>(null);
  const action = useAction();
  const clearFeedback = () => { setNotice(''); setTestResult(undefined); action.setError(''); };
  const patch = (value: Partial<ProviderConfig>) => {
    if (value.baseUrl !== undefined && connectionOrigin(value.baseUrl) !== connectionOrigin(provider.baseUrl)) {
      setCredential(''); setForgetCredential(false);
    }
    setProvider(previous => ({ ...previous, ...value })); clearFeedback();
  };
  const savedExecutionKey = snapshot?.credentialConfigured === true
    && connectionOrigin(snapshot.provider.baseUrl) === connectionOrigin(provider.baseUrl);
  const savedWebKey = snapshot?.webCredentialConfigured === true
    && connectionOrigin(snapshot.webSearchBaseUrl ?? DEFAULT_WEB_BASE_URL) === connectionOrigin(webBaseUrl);
  const canSearchWeb = webCapabilityAvailable(provider, !forgetCredential && (savedExecutionKey || !!credential.trim()),
    !forgetWebCredential && (savedWebKey || (!!connectionOrigin(webBaseUrl || DEFAULT_WEB_BASE_URL) && !!webCredential.trim())));
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const workspace = document.getElementById('root'), previousInert = workspace?.inert ?? false;
    // The settings page is portalled beside the workspace, which keeps its view and drafts mounted.
    if (workspace) workspace.inert = true;
    page.current?.focus();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[aria-modal="true"]')) {
        event.preventDefault(); close(false);
      }
    };
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('keydown', escape);
      if (workspace) workspace.inert = previousInert;
      previousFocus?.focus();
    };
  }, [close]);
  const chooseTab = (next: SettingsTab) => { setTab(next); clearFeedback(); };
  const connectionFields = () => ({ protocol: provider.protocol, model: provider.model.trim(), baseUrl: provider.baseUrl.trim(), apiFamily: provider.apiFamily ?? null });
  const saveModel = () => void action.run(async () => {
    clearFeedback();
    const saved = await command<{ credentialCleanupPending?: boolean }>('settings.save', {
      provider: { ...connectionFields(), contextPresetTokens: provider.contextPresetTokens ?? DEFAULT_CONTEXT_PRESET,
        thinkingEffort: provider.thinkingEffort ?? 'high', webSearchEnabled: provider.webSearchEnabled !== false },
      ...(credential.trim() ? { credential: credential.trim() } : {}), forgetCredential,
      webSearch: { baseUrl: webBaseUrl.trim(), ...(webCredential.trim() ? { credential: webCredential.trim() } : {}), forgetCredential: forgetWebCredential },
    }, { reportError: false });
    setCredential(''); setForgetCredential(false); setWebCredential(''); setForgetWebCredential(false);
    setNotice(saved.credentialCleanupPending
      ? '设置已生效，旧密钥已停用。旧密文暂未清理，请检查数据目录权限后重启图记。'
      : '设置已保存。');
  });
  const testConnection = () => void action.run(async () => {
    clearFeedback(); setTesting(true);
    try {
      setTestResult(await command<ConnectionTestResult>('settings.testConnection', {
        provider: connectionFields(), ...(credential.trim() ? { credential: credential.trim() } : {}),
      }, { reportError: false }));
    } finally { setTesting(false); }
  });
  const missingConnectionFields = !provider.model.trim() || !provider.baseUrl.trim();
  const selectedPreset = officialDeepSeek(provider) ? 'DeepSeek' : officialOpenAI(provider) ? 'OpenAI' : '自定义';
  return createPortal(<section ref={page} className="ai-settings-page" aria-label="应用设置" tabIndex={-1} data-ai-settings-page
    style={{ '--settings-sidebar-width': `${sidebarWidth}px` } as CSSProperties}>
    <aside className="ai-settings-sidebar" data-ai-settings-sidebar aria-label="设置导航">
      <button type="button" className="ai-settings-back" data-ai-settings-back onClick={() => close(false)} aria-label="返回工作区"><ArrowLeft size={17} />返回</button>
      <div className="ai-settings-brand"><span><img src="/brand/app-icon.png" width={32} height={32} alt="图记" /></span><div><p>图记</p><h2>应用设置</h2></div></div>
      <nav className="ai-settings-tabs" role="tablist" aria-label="设置分类" aria-orientation="vertical">{tabs.map((item, index) => {
        const Icon = item.icon;
        return <button key={item.id} type="button" id={'settings-tab-' + item.id} role="tab" aria-selected={tab === item.id} aria-controls={'settings-panel-' + item.id}
          tabIndex={tab === item.id ? 0 : -1} data-settings-tab={item.id} onClick={() => chooseTab(item.id)}
          onKeyDown={event => {
            const target = ['ArrowDown', 'ArrowRight'].includes(event.key) ? (index + 1) % tabs.length : ['ArrowUp', 'ArrowLeft'].includes(event.key) ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
            if (target < 0) return; event.preventDefault(); chooseTab(tabs[target].id); document.getElementById('settings-tab-' + tabs[target].id)?.focus();
          }}><Icon size={17} aria-hidden="true" /><span>{item.label}</span>{item.id === 'about' && showUpdateDot && <span className="ai-update-dot ml-auto" aria-label="有可用更新" />}</button>;
      })}</nav>
    </aside>
    <main className="ai-settings-main" data-ai-settings-content>
      <header className="ai-settings-heading"><div><p>应用设置</p><h1>{tabs.find(item => item.id === tab)?.label}</h1></div></header>
      <div className="ai-settings-scroll new-scroll"><div className="ai-settings-form">
    <section role="tabpanel" id="settings-panel-model" aria-labelledby="settings-tab-model" hidden={tab !== 'model'} className="ai-column">
      <fieldset className="ai-column ai-model-settings" disabled={action.busy}>
      <div className="ai-settings-intro"><h3>连接你使用的模型</h3><p className="ai-muted">密钥在本机加密保存；留空保留已有密钥。</p></div>
      <div className="ai-row" role="group" aria-label="厂商预设">{modelPresets.map(preset => <button type="button" className="ai-button" key={preset.label}
        aria-pressed={preset.label === selectedPreset} data-active={preset.label === selectedPreset}
        onClick={() => patch({ baseUrl: preset.baseUrl, protocol: preset.protocol, apiFamily: preset.apiFamily,
          model: preset.label === selectedPreset && provider.baseUrl ? provider.model : preset.model })}>{preset.label}</button>)}</div>
      <label className="ai-label">API 基础地址<input type="url" className="ai-input" value={provider.baseUrl} onChange={event => {
        const baseUrl = event.target.value;
        patch({ baseUrl, apiFamily: officialDeepSeek({ baseUrl, apiFamily: 'deepseek' }) ? 'deepseek' : undefined });
      }} placeholder="https://api.deepseek.com" data-ai-base-url /></label>
      <label className="ai-label">模型名称<input className="ai-input" value={provider.model} onChange={event => patch({ model: event.target.value })} placeholder="填写提供方支持的模型 ID" data-ai-model /></label>
      <label className="ai-label">API 密钥<AiCredentialInput value={credential} onChange={value => { setCredential(value); setForgetCredential(false); clearFeedback(); }}
        placeholder={forgetCredential ? '保存后清除密钥' : savedExecutionKey ? '已保存，留空保留' : '输入密钥'} /></label>
      {savedExecutionKey && <div><button type="button" className="ai-button ai-settings-clear-key" onClick={() => {
        setCredential(''); setForgetCredential(!forgetCredential); clearFeedback();
      }}>{forgetCredential ? '撤销清除' : '清除 API 密钥'}</button></div>}
      <label className="ai-label">API 协议<select className="ai-input" value={provider.protocol} onChange={event => patch({ protocol: event.target.value as ProviderConfig['protocol'] })} data-ai-protocol><option value="responses">Responses API</option><option value="chat-completions">Chat Completions API</option></select></label>
      <section className="ai-card ai-column ai-model-parameters">
        <h3>常用参数与联网</h3>
        <div className="ai-model-parameter-fields">
          <label className="ai-label">上下文窗口<select className="ai-input" value={provider.contextPresetTokens ?? DEFAULT_CONTEXT_PRESET}
            onChange={event => patch({ contextPresetTokens: Number(event.target.value) as ContextPresetTokens })}>
            {CONTEXT_PRESETS.map(tokens => <option value={tokens} key={tokens}>{tokens / 1000}k</option>)}
          </select></label>
          <label className="ai-label">思考力度<select className="ai-input" value={provider.thinkingEffort ?? 'high'} onChange={event => patch({ thinkingEffort: event.target.value as ThinkingEffort })}>
            <option value="none">关闭思考</option><option value="low">低</option><option value="high">高</option><option value="max">最高</option>
          </select></label>
        </div>
        {canSearchWeb && <label className="ai-check"><input type="checkbox" checked={provider.webSearchEnabled !== false}
          onChange={event => patch({ webSearchEnabled: event.target.checked })} />默认开启联网搜索</label>}
        <details className="ai-settings-advanced">
          <summary>独立联网服务（DeepSeek Tools）</summary>
          <div className="ai-column">
            <label className="ai-label">独立联网地址<input type="url" className="ai-input" value={webBaseUrl} placeholder={DEFAULT_WEB_BASE_URL} onChange={event => {
              const baseUrl = event.target.value;
              if (connectionOrigin(baseUrl || DEFAULT_WEB_BASE_URL) !== connectionOrigin(webBaseUrl || DEFAULT_WEB_BASE_URL)) {
                setWebCredential(''); setForgetWebCredential(false);
              }
              setWebBaseUrl(baseUrl); clearFeedback();
            }} /></label>
            <label className="ai-label">独立联网密钥<AiCredentialInput webSearch value={webCredential} onChange={value => {
              setWebCredential(value); setForgetWebCredential(false); clearFeedback();
            }} placeholder={forgetWebCredential ? '保存后清除密钥' : savedWebKey ? '已保存，留空保留' : '输入独立密钥'} /></label>
            {(savedWebKey || !!webCredential) && <div><button type="button" className="ai-button ai-settings-clear-key" onClick={() => {
              setWebCredential(''); setForgetWebCredential(savedWebKey && !forgetWebCredential); clearFeedback();
            }}>{forgetWebCredential ? '撤销清除' : '清除独立联网密钥'}</button></div>}
          </div>
        </details>
      </section>
      </fieldset>
    </section>
    <section role="tabpanel" id="settings-panel-appearance" aria-labelledby="settings-tab-appearance" hidden={tab !== 'appearance'} className="ai-column">
      <UiSoundSettings />
    </section>
    <section role="tabpanel" id="settings-panel-personalization" aria-labelledby="settings-tab-personalization" hidden={tab !== 'personalization'} className="ai-column">
      {tab === 'personalization' && <CanvasBackgroundSettings />}
    </section>
    <section role="tabpanel" id="settings-panel-shortcuts" aria-labelledby="settings-tab-shortcuts" hidden={tab !== 'shortcuts'} className="ai-column">
      <ShortcutReference />
    </section>
    <section role="tabpanel" id="settings-panel-about" aria-labelledby="settings-tab-about" hidden={tab !== 'about'} className="ai-column">
      {tab === 'about' && <AppUpdateSettings />}
    </section>
      </div></div>
      {(tab === 'model' || action.error || notice) && <footer className="ai-settings-footer"><div>
        {action.error || testResult?.ok === false ? <AiError text={action.error || testResult?.message} />
          : (notice || testResult) && <p role="status" className="ai-settings-notice">{notice || `${testResult?.message}（${testResult?.latencyMs ?? 0} ms）`}</p>}
        {tab === 'model' && <div className="ai-row ai-model-actions">
          <button type="button" className="ai-button" data-ai-test-connection disabled={action.busy || missingConnectionFields || forgetCredential}
            onClick={testConnection}>{testing ? '正在测试…' : '测试连接'}</button>
          <button type="button" className="ai-button ai-button-primary" data-ai-save-settings disabled={action.busy || missingConnectionFields}
            onClick={saveModel}>{action.busy && !testing ? '正在保存…' : '保存模型设置'}</button>
        </div>}
      </div></footer>}
    </main>
  </section>, document.body);
}
