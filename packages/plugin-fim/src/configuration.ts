import type { FimConfigureParams, FimStatusResponse } from './index.js';

export function mountFimConfiguration(
  container: HTMLElement,
  readStatus: () => Promise<FimStatusResponse>,
  configure: (params: FimConfigureParams) => Promise<FimStatusResponse>,
): () => void {
  const form = document.createElement('form');
  form.className = 'vp-fim-settings';
  const label = (text: string, control: HTMLElement, flag = false) => {
    const element = document.createElement('label');
    element.className = flag ? 'vp-fim-flag' : 'vp-fim-field';
    element.append(text, ' ', control);
    form.append(element);
  };
  const input = (text: string, type: string) => {
    const element = document.createElement('input');
    element.type = type;
    if (type !== 'checkbox') element.className = 'vp-input';
    label(text, element, type === 'checkbox');
    return element;
  };
  const enabled = input('Enable inline completion', 'checkbox');
  const protocol = document.createElement('select');
  for (const [value, name] of [['open_ai', 'OpenAI-compatible'], ['llama_cpp', 'llama.cpp']] as const) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = name;
    protocol.append(option);
  }
  label('Protocol', protocol);
  const endpoint = input('Endpoint', 'url');
  const model = input('Model', 'text');
  const key = input('API key', 'password');
  key.autocomplete = 'off';
  const clearKey = input('Clear stored API key', 'checkbox');
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'vp-btn';
  save.textContent = 'Save Settings';
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const shortcut = document.createElement('p');
  shortcut.textContent = 'In VEdit, press Alt+\\ to request a suggestion, Tab to accept, or Escape to dismiss.';
  form.append(save, status, shortcut);
  container.append(form);

  let mounted = true;
  const update = (value: FimStatusResponse) => {
    if (!mounted) return;
    enabled.checked = value.enabled;
    protocol.value = value.protocol;
    endpoint.value = value.endpoint;
    model.value = value.model;
    key.placeholder = value.api_key_configured ? 'Key configured' : '';
    status.textContent = value.available ? 'Inline completion is ready.' : value.reason ?? 'Inline completion is unavailable.';
  };
  const showError = (error: unknown) => {
    if (mounted) status.textContent = error instanceof Error ? error.message : String(error);
  };
  save.disabled = true;
  void readStatus().then(update, showError).finally(() => { save.disabled = false; });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    const apiKey = clearKey.checked ? null : key.value || undefined;
    key.value = '';
    clearKey.checked = false;
    void configure({
      enabled: enabled.checked,
      protocol: protocol.value === 'llama_cpp' ? 'llama_cpp' : 'open_ai',
      endpoint: endpoint.value,
      model: model.value,
      api_key: apiKey,
    }).then(update, showError).finally(() => { save.disabled = false; });
  });
  return () => {
    mounted = false;
    key.value = '';
    form.remove();
  };
}
