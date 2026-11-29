const $ = selector => document.querySelector(selector);
const state = {
  token: sessionStorage.getItem('codexRemoteToken') || '',
  ws: null,
  seq: 1,
  pending: new Map(),
  connected: false,
  ready: false,
  authenticated: false,
  reconnectTimer: null,
  threadId: localStorage.getItem('codexRemoteThread') || null,
  restored: false,
  turnId: null,
  busy: false,
  models: [],
  modes: [],
  files: [],
  sentFiles: [],
  eventBuffer: new Map(),
  pendingChanges: new Map(),
  activeApproval: null,
  activeQuestion: null,
  githubDeviceId: null,
  githubPollTimer: null,
  siwcPairCode: null,
  providerPrompted: false
};

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove('show'), 3200);
}
function authHeaders() { return { Authorization: `Bearer ${state.token}` }; }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...authHeaders(), ...(options.headers || {}) } });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(body.error || response.statusText || `HTTP ${response.status}`);
  }
  if (response.status === 204) return null;
  return response.json();
}
function showLogin() { $('#login').classList.remove('hidden'); }
function hideLogin() { $('#login').classList.add('hidden'); }
function setConnection(ready) {
  $('#connectionLabel').textContent = ready ? 'Server online' : state.connected ? 'Starting server…' : 'Reconnecting…';
  $('#connectionDot').classList.toggle('ready', Boolean(ready));
}
function scheduleReconnect() {
  if (state.reconnectTimer || !state.token) return;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect();
  }, 2500);
}
function connect() {
  if (!state.token) { showLogin(); return; }
  if (state.ws && [WebSocket.CONNECTING, WebSocket.OPEN].includes(state.ws.readyState)) return;
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${protocol}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    state.connected = true;
    ws.send(JSON.stringify({ type: 'auth', token: state.token }));
    setConnection(false);
  };
  ws.onmessage = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === 'authenticated') {
      state.authenticated = true;
      checkAccount();
      return;
    }
    if (message.type === 'provider-status') { checkAccount(); return; }
    if (message.type === 'rpc-result' || message.type === 'rpc-error') {
      const pending = state.pending.get(message.requestId);
      if (!pending) return;
      state.pending.delete(message.requestId);
      message.type === 'rpc-error' ? pending.reject(new Error(message.error)) : pending.resolve(message.result);
      return;
    }
    if (message.type === 'status') {
      state.ready = Boolean(message.ready);
      setConnection(state.ready);
      if (state.ready) {
        loadModels();
        loadHistory();
        checkAccount();
        if (!state.restored) { state.restored = true; restoreLastThread(); }
      }
      return;
    }
    if (message.type === 'server-request') { showApproval(message); return; }
    if (message.type === 'event') { handleEvent(message.method, message.params || {}); return; }
    if (message.type === 'error') toast(message.error || 'Codex error');
    if (message.type === 'diagnostic') console.debug('[Codex]', message.text);
  };
  ws.onclose = event => {
    state.connected = false;
    state.authenticated = false;
    state.ready = false;
    state.restored = false;
    state.busy = false;
    state.turnId = null;
    setBusy(false);
    setConnection(false);
    for (const pending of state.pending.values()) pending.reject(new Error('Connection closed'));
    state.pending.clear();
    if (event.code === 4401) {
      state.token = '';
      sessionStorage.removeItem('codexRemoteToken');
      showLogin();
      toast('Access token rejected. Please sign in again.');
      return;
    }
    scheduleReconnect();
  };
  ws.onerror = () => setConnection(false);
}
function rpc(method, params = {}, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN || !state.authenticated) {
      reject(new Error('Not connected to Codex Remote'));
      return;
    }
    const requestId = state.seq++;
    const timer = setTimeout(() => {
      state.pending.delete(requestId);
      reject(new Error(`${method} timed out`));
    }, timeoutMs);
    state.pending.set(requestId, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); }
    });
    state.ws.send(JSON.stringify({ method, params, requestId }));
  });
}

async function checkAccount() {
  try {
    const result = await api('/api/siwc/status');
    const connected = Boolean(result.connected);
    const accountName = result.account?.email || 'ChatGPT connected';
    $('#account').innerHTML = `<i></i> ${connected ? escapeHtml(accountName) : 'Codex offline'}`;
    $('#codexStatus').textContent = connected ? (result.codexReady ? accountName : `${accountName} · starting`) : 'Not connected';
    $('#connectCodex').textContent = connected ? 'Disconnect' : 'Continue with ChatGPT';
    if (connected) $('#devicePanel').classList.add('hidden');
    updateConnectionCount();
  } catch (error) { console.warn('ChatGPT connection status:', error.message); }
  try {
    const result = await api('/api/github/status');
    $('#githubStatus').textContent = result.connected ? `Connected as @${result.account?.login || 'GitHub user'}` : 'Not connected';
    $('#connectGithub').textContent = result.connected ? 'Disconnect' : 'Connect';
    updateConnectionCount(result.connected);
    if ($('#codexStatus').textContent === 'Not connected' && !result.connected && !state.providerPrompted) {
      state.providerPrompted = true;
      $('#providerModal').classList.remove('hidden');
    }
  } catch (error) { console.warn('GitHub status:', error.message); }
}

function escapeHtml(value) { return String(value).replace(/[&<>"']/g, char => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[char])); }
function updateConnectionCount(githubConnected = $('#githubStatus').textContent !== 'Not connected') {
  const codexConnected = $('#codexStatus').textContent !== 'Not connected';
  const count = Number(codexConnected) + Number(Boolean(githubConnected));
  $('#connectionCount').textContent = `${count}/2`;
  $('#connectionDot').classList.toggle('ready', state.ready);
  $('#connectionLabel').textContent = state.ready ? 'Server online' : 'Server connecting';
}
function openProviders() { $('#providerModal').classList.remove('hidden'); checkAccount(); }
async function connectCodex() {
  if ($('#codexStatus').textContent !== 'Not connected') {
    try {
      const result = await api('/api/siwc/disconnect', { method: 'POST' });
      $('#codexStatus').textContent = 'Not connected';
      $('#account').innerHTML = '<i></i> Codex offline';
      $('#connectCodex').textContent = 'Continue with ChatGPT';
      updateConnectionCount();
      toast(result.revocationConfirmed ? 'ChatGPT session revoked and cleared.' : 'Session cleared locally. OpenAI revocation could not be confirmed.');
    } catch (error) { toast(error.message); }
    return;
  }
  try {
    const result = await api('/api/siwc/pair/create', { method: 'POST' });
    state.siwcPairCode = result.pairCode;
    $('#deviceProvider').textContent = 'SIGN IN WITH CHATGPT';
    $('#deviceLink').href = 'https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms';
    $('#deviceLink').textContent = 'Why local sign-in is required ↗';
    $('#deviceCode').textContent = result.pairCode;
    $('#deviceStatus').textContent = 'Run the helper on a computer with this repository checked out. It will ask for the pairing code above, open the official OpenAI sign-in page, then transfer the validated session over HTTPS. The pairing code expires in 10 minutes.';
    $('#siwcCommand').textContent = `node scripts/siwc-login.mjs --server ${location.origin}`;
    $('#copyDeviceCode').textContent = 'Copy helper command';
    $('#copyPairCode').classList.remove('hidden');
    $('#devicePanel').classList.remove('hidden');
    $('#devicePanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) { toast(`ChatGPT sign-in could not start: ${error.message}`); }
}

async function connectGithub() {
  try {
    state.siwcPairCode = null;
    $('#siwcCommand').textContent = '';
    $('#copyPairCode').classList.add('hidden');
    $('#copyDeviceCode').textContent = 'Copy code';
    const result = await api('/api/github/device', { method: 'POST' });
    state.githubDeviceId = result.id;
    $('#deviceProvider').textContent = 'GITHUB DEVICE SIGN-IN';
    $('#deviceLink').href = result.verificationUri;
    $('#deviceLink').textContent = 'Open GitHub verification page ↗';
    $('#deviceCode').textContent = result.userCode;
    $('#deviceStatus').textContent = 'Waiting for GitHub authorization…';
    $('#devicePanel').classList.remove('hidden');
    $('#devicePanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    clearInterval(state.githubPollTimer);
    state.githubPollTimer = setInterval(pollGithub, Math.max(5000, result.interval * 1000));
  } catch (error) { toast(`GitHub sign-in failed: ${error.message}`); }
}
async function pollGithub() {
  if (!state.githubDeviceId) return;
  try {
    const result = await api('/api/github/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: state.githubDeviceId }) });
    if (result.status === 'connected') {
      clearInterval(state.githubPollTimer);
      state.githubPollTimer = null;
      state.githubDeviceId = null;
      $('#githubStatus').textContent = `Connected as @${result.account?.login || 'GitHub user'}`;
      $('#connectGithub').textContent = 'Disconnect';
      $('#deviceStatus').textContent = 'GitHub connected. Git operations are now available to Codex.';
      $('#devicePanel').classList.add('hidden');
      updateConnectionCount(true);
      toast('GitHub connected.');
    } else if (result.status === 'failed') {
      clearInterval(state.githubPollTimer); state.githubPollTimer = null; state.githubDeviceId = null;
      $('#deviceStatus').textContent = result.error || 'Authorization failed.';
    }
  } catch (error) {
    clearInterval(state.githubPollTimer); state.githubPollTimer = null; state.githubDeviceId = null;
    $('#deviceStatus').textContent = error.message;
  }
}
async function disconnectGithub() {
  try { await api('/api/github/disconnect', { method: 'POST' }); $('#githubStatus').textContent = 'Not connected'; $('#connectGithub').textContent = 'Connect'; updateConnectionCount(false); toast('GitHub disconnected.'); }
  catch (error) { toast(error.message); }
}

async function loadModels() {
  try {
    const result = await rpc('model/list', { limit: 100, includeHidden: false });
    state.models = result?.data || [];
    const select = $('#model');
    const previous = select.value;
    select.replaceChildren();
    for (const model of state.models.filter(item => !item.hidden)) {
      const option = document.createElement('option');
      option.value = model.model || model.id;
      option.textContent = model.displayName || model.model || model.id;
      select.append(option);
    }
    const selected = state.models.find(item => (item.model || item.id) === previous)
      || state.models.find(item => item.isDefault)
      || state.models.find(item => !item.hidden);
    if (selected) select.value = selected.model || selected.id;
    updateEfforts();
  } catch (error) { toast(`Could not load models: ${error.message}`); }

  try {
    const result = await rpc('collaborationMode/list');
    state.modes = result?.data || result?.modes || [];
    const select = $('#goal');
    select.replaceChildren(new Option('Default', 'default'));
    for (const mode of state.modes) {
      const value = mode.mode || mode.id;
      if (!value) continue;
      select.add(new Option(mode.name || mode.displayName || value, value));
    }
  } catch (error) {
    console.debug('Collaboration modes unavailable:', error.message);
    $('#goal').replaceChildren(new Option('Default', 'default'));
  }
}
function updateEfforts() {
  const model = state.models.find(item => (item.model || item.id) === $('#model').value);
  const select = $('#effort');
  const previous = select.value;
  select.replaceChildren();
  const efforts = model?.supportedReasoningEfforts || [];
  for (const item of efforts) {
    const value = item.reasoningEffort;
    if (value) select.add(new Option(value[0].toUpperCase() + value.slice(1), value));
  }
  if (!select.options.length) select.add(new Option('Default', ''));
  const defaultValue = model?.defaultReasoningEffort || select.options[0].value;
  select.value = [...select.options].some(option => option.value === previous) ? previous : defaultValue;
}

async function loadHistory() {
  try {
    const result = await rpc('thread/list', {
      limit: 50,
      sortKey: 'updated_at',
      sortDirection: 'desc',
      sourceKinds: ['cli', 'vscode', 'appServer']
    });
    const threads = result?.data || result?.threads || [];
    const history = $('#history');
    history.replaceChildren();
    if (!threads.length) {
      history.innerHTML = '<div class="muted pad">No conversations yet.</div>';
      return;
    }
    for (const thread of threads) {
      const button = document.createElement('button');
      button.className = `history-item${thread.id === state.threadId ? ' active' : ''}`;
      const dot = document.createElement('i');
      dot.className = 'dot';
      const label = document.createElement('span');
      label.textContent = thread.name || thread.preview || 'Untitled conversation';
      button.append(dot, label);
      button.title = label.textContent;
      button.onclick = () => openThread(thread.id);
      history.append(button);
    }
  } catch (error) { console.warn('Conversation history:', error.message); }
}
function clearMessages() {
  $('#messages').replaceChildren();
  $('#welcome').classList.remove('hidden');
}
function addMessage(role, text) {
  $('#welcome').classList.add('hidden');
  const row = document.createElement('div');
  row.className = `message ${role}`;
  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.textContent = role === 'user' ? 'Y' : 'C';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text || '';
  row.append(avatar, bubble);
  $('#messages').append(row);
  $('#messages').scrollTop = $('#messages').scrollHeight;
  return bubb