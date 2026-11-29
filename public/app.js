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

async function checkAccou