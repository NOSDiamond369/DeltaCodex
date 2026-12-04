(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const state = { agents: [], view: 'crew', activity: [], refreshTimer: null, lastEventAt: 0 };
  const D = () => window.DeltaCodex;

  function toast(message) {
    const node = $('#toast');
    if (!node) return;
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove('show'), 3200);
  }

  function setView(view) {
    state.view = view === 'direct' ? 'direct' : 'crew';
    $('#crewView')?.classList.toggle('active', state.view === 'crew');
    $('#directView')?.classList.toggle('active', state.view === 'direct');
    $('#navCrew')?.classList.toggle('active', state.view === 'crew');
    $('#navDirect')?.classList.toggle('active', state.view === 'direct');
    document.body.classList.toggle('direct-mode', state.view === 'direct');
    $('#crumb').textContent = state.view === 'crew' ? 'Command deck' : 'Direct session';
    $('#sidebar').classList.remove('open');
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function statusLabel(status) {
    return ({
      idle: 'Standing by',
      starting: 'Waking up',
      running: 'Working',
      paused: 'Paused',
      interrupted: 'Interrupted',
      error: 'Needs attention'
    })[status] || 'Unknown';
  }

  function shortDate(value) {
    if (!value) return 'Not yet';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Recently';
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }

  function renderNav() {
    const box = $('#agentNav');
    box.replaceChildren();
    for (const agent of state.agents.slice(0, 8)) {
      const button = element('button', 'agent-nav-item');
      const dot = element('i', 'agent-nav-dot ' + agent.status);
      const name = element('span', '', agent.name);
      button.append(dot, name);
      button.disabled = !agent.threadId;
      button.title = agent.lastTask || agent.roleLabel;
      button.addEventListener('click', () => openAgent(agent));
      box.append(button);
    }
    if (!state.agents.length) box.append(element('p', 'sidebar-empty', 'No workers yet'));
  }

  function agentCard(agent) {
    const card = element('article', 'agent-card');
    card.dataset.id = agent.id;
    const head = element('div', 'agent-card-head');
    const identity = element('div', 'agent-identity');
    const avatar = element('div', 'agent-avatar', '∆');
    const labels = element('div', 'agent-identity-copy');
    labels.append(element('strong', 'agent-name', agent.name), element('span', 'agent-role', agent.roleLabel));
    identity.append(avatar, labels);
    const statePill = element('span', 'agent-status ' + agent.status);
    statePill.append(element('i', 'status-light'), document.createTextNode(statusLabel(agent.status)));
    head.append(identity, statePill);

    const description = element('p', 'agent-description', agent.roleDescription);
    const taskLabel = element('div', 'micro-label', 'LATEST ASSIGNMENT');
    const task = element('div', 'agent-task', agent.lastTask || 'No assignment yet. This worker is ready for its first brief.');
    const work = element('div', 'agent-workspace');
    work.append(element('span', 'workspace-glyph', '⌘'), element('code', '', 'Private workspace · ' + agent.id.slice(0, 8)));
    const foot = element('div', 'agent-card-foot');
    const open = element('button', 'text-button', agent.threadId ? 'Open thread ↗' : 'Thread on first task');
    open.disabled = !agent.threadId;
    open.addEventListener('click', () => openAgent(agent));
    const controls = element('div', 'agent-controls');
    if (agent.status === 'running' || agent.status === 'starting') {
      const stop = element('button', 'quiet-button danger-text', 'Stop');
      stop.addEventListener('click', () => stopAgent(agent));
      controls.append(stop);
    } else if (['paused', 'interrupted', 'error'].includes(agent.status) && agent.threadId) {
      const resume = element('button', 'quiet-button', 'Resume');
      resume.addEventListener('click', () => resumeAgent(agent));
      controls.append(resume);
    }
    foot.append(open, controls);
    card.append(head, description, taskLabel, task, work, foot);
    return card;
  }

  function renderTargets() {
    const box = $('#dispatchTargets');
    box.replaceChildren();
    if (!state.agents.length) {
      box.append(element('div', 'target-empty', 'Create a Dex worker to enable dispatch.'));
      return;
    }
    for (const agent of state.agents) {
      const label = element('label', 'target-option');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.name = 'target';
      input.value = agent.id;
      const marker = element('i', 'target-check');
      const copy = element('span', 'target-copy');
      copy.append(element('strong', '', agent.name), element('small', '', agent.roleLabel));
      const dot = element('i', 'target-status ' + agent.status);
      label.append(input, marker, copy, dot);
      box.append(label);
    }
    updateTargetCount();
  }

  function updateTargetCount() {
    const selected = boxTargets().filter(input => input.checked).length;
    $('#targetCount').textContent = selected ? selected + ' selected' : 'Choose workers';
  }

  function boxTargets() {
    return [...document.querySelectorAll('#dispatchTargets input[name="target"]')];
  }

  function renderStats() {
    const active = state.agents.filter(a => ['running', 'starting'].includes(a.status)).length;
    const completed = state.agents.filter(a => a.lastEvent === 'completed').length;
    const held = state.agents.filter(a => ['paused', 'interrupted', 'error'].includes(a.status)).length;
    $('#statsWorkers').textContent = String(state.agents.length).padStart(2, '0');
    $('#statsRunning').textContent = String(active).padStart(2, '0');
    $('#statsCompleted').textContent = String(completed).padStart(2, '0');
    $('#statsHeld').textContent = String(held).padStart(2, '0');
    $('#crewCount').textContent = state.agents.length + ' workers';
    $('#crewCountMain').textContent = state.agents.length ? state.agents.length + ' registered' : 'server-side';
    $('#crewEmpty').classList.toggle('hidden', state.agents.length > 0);
    $('#agentsGrid').classList.toggle('hidden', state.agents.length === 0);
  }

  function renderActivity() {
    const box = $('#activityFeed');
    box.replaceChildren();
    if (!state.activity.length) {
      const empty = element('div', 'activity-empty');
      empty.append(element('span', 'activity-empty-mark', '◌'), element('strong', '', 'Quiet channel'), element('p', '', 'Worker activity will appear here as tasks move.'));
      box.append(empty);
      return;
    }
    for (const item of state.activity.slice(0, 12)) {
      const row = element('div', 'activity-row');
      const mark = element('i', 'activity-mark ' + item.kind);
      const copy = element('div', 'activity-copy');
      copy.append(element('strong', '', item.title), element('span', '', item.detail));
      row.append(mark, copy, element('time', '', item.time));
      box.append(row);
    }
  }

  function addActivity(title, detail, kind = 'neutral') {
    state.activity.unshift({ title, detail, kind, time: new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date()) });
    state.activity = state.activity.slice(0, 24);
    renderActivity();
  }

  function render() {
    const grid = $('#agentsGrid');
    grid.replaceChildren(...state.agents.map(agentCard));
    renderNav();
    renderTargets();
    renderStats();
  }

  async function loadAgents() {
    try {
      const result = await D().api('/api/agents');
      state.agents = result.agents || [];
      render();
      const status = await D().api('/api/siwc/status');
      const online = !!status.codexReady;
      $('#serverPulse').classList.toggle('online', online);
      $('#serverPulseLabel').textContent = online ? 'CODEX ONLINE' : status.connected ? 'STARTING SESSION' : 'AWAITING SIGN-IN';
      $('#serverHint').textContent = status.connected ? (online ? 'The server is ready for dispatch.' : 'The ChatGPT session is connected. Codex is starting.') : 'Connect your ChatGPT account to wake the workers.';
    } catch (error) {
      if (error.message === 'Unauthorized') return;
      console.warn('Could not refresh the Dex crew', error);
    }
  }

  async function createAgent() {
    const name = $('#agentName').value.trim();
    const role = $('#agentRole').value;
    const backgroundConsent = $('#backgroundConsent').checked;
    if (!name) return toast('Give this worker a name first.');
    if (!backgroundConsent) return toast('Confirm the background-work authorization to continue.');
    const button = $('#createAgent');
    button.disabled = true;
    button.textContent = 'Creating…';
    try {
      const result = await D().api('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, role, backgroundConsent })
      });
      $('#agentModal').classList.add('hidden');
      $('#agentName').value = '';
      $('#backgroundConsent').checked = false;
      await loadAgents();
      addActivity(result.agent.name + ' joined the crew', result.agent.roleLabel + ' · private workspace created', 'good');
      toast('Worker created. Assign its first task from the dispatch panel.');
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
      button.textContent = 'Create worker';
    }
  }

  async function dispatch() {
    const message = $('#dispatchPrompt').value.trim();
    const agentIds = boxTargets().filter(input => input.checked).map(input => input.value);
    if (!message) return toast('Write the task before dispatch.');
    if (!agentIds.length) return toast('Select at least one worker.');
    if (agentIds.length > 12) return toast('Dispatch is limited to twelve workers at a time.');
    const button = $('#dispatchSend');
    button.disabled = true;
    button.textContent = 'Dispatching…';
    try {
      const result = await D().api('/api/agents/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentIds, message, model: $('#model').value || undefined, effort: $('#effort').value || undefined })
      });
      const accepted = (result.results || []).filter(row => row.ok).length;
      const failed = (result.results || []).length - accepted;
      $('#dispatchPrompt').value = '';
      addActivity('Task dispatched', accepted + ' worker(s) accepted the assignment' + (failed ? ' · ' + failed + ' failed' : ''), accepted ? 'good' : 'warn');
      toast(accepted + ' worker(s) received the task' + (failed ? '. ' + failed + ' failed.' : '.'));
      await loadAgents();
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
      button.textContent = 'Dispatch task';
    }
  }

  async function stopAgent(agent) {
    try {
      await D().api('/api/agents/' + encodeURIComponent(agent.id) + '/stop', { method: 'POST' });
      addActivity(agent.name + ' stopped', 'The active turn was interrupted by the operator', 'warn');
      await loadAgents();
    } catch (error) {
      toast(error.message);
    }
  }

  async function resumeAgent(agent) {
    try {
      await D().api('/api/agents/' + encodeURIComponent(agent.id) + '/resume', { method: 'POST' });
      addActivity(agent.name + ' resumed', 'Continuing the previous assignment from its saved thread', 'good');
      await loadAgents();
    } catch (error) {
      toast(error.message);
    }
  }

  async function openAgent(agent) {
    if (!agent.threadId) return toast('Assign the worker its first task to create a Codex thread.');
    setView('direct');
    await D().openThread(agent.threadId);
  }

  function handleCodexEvent(event) {
    const { method, params = {} } = event.detail || {};
    const threadId = params.threadId || params.turn?.threadId || params.item?.threadId;
    if (!threadId) return;
    const agent = state.agents.find(item => item.threadId === threadId);
    if (!agent) return;
    const now = Date.now();
    if (method === 'turn/started') {
      agent.status = 'running';
      addActivity(agent.name + ' started work', agent.lastTask || 'New turn', 'good');
    } else if (method === 'turn/completed') {
      const status = params.turn?.status;
      agent.status = status === 'completed' ? 'idle' : status === 'interrupted' ? 'paused' : 'error';
      agent.lastEvent = status || 'completed';
      addActivity(agent.name + (status === 'completed' ? ' finished' : status === 'interrupted' ? ' paused' : ' hit an error'), agent.lastTask || 'Assignment update', status === 'completed' ? 'good' : 'warn');
    } else if (method === 'item/commandExecution/started' || method === 'item/fileChange/started') {
      if (now - state.lastEventAt > 900) {
        state.lastEventAt = now;
        addActivity(agent.name + ' is active', method.includes('command') ? 'Executing an approved command' : 'Applying workspace changes', 'neutral');
      }
    }
    renderStats();
    renderNav();
    if (method === 'turn/started' || method === 'turn/completed') loadAgents();
  }

  $('#navCrew').addEventListener('click', () => setView('crew'));
  $('#navDirect').addEventListener('click', () => setView('direct'));
  $('#createAgentOpen').addEventListener('click', () => $('#agentModal').classList.remove('hidden'));
  $('#createAgentOpenSecondary').addEventListener('click', () => $('#agentModal').classList.remove('hidden'));
  $('#crewEmptyCreate').addEventListener('click', () => $('#agentModal').classList.remove('hidden'));
  $('#agentModalClose').addEventListener('click', () => $('#agentModal').classList.add('hidden'));
  $('#agentModalCancel').addEventListener('click', () => $('#agentModal').classList.add('hidden'));
  $('#createAgent').addEventListener('click', createAgent);
  $('#dispatchSend').addEventListener('click', dispatch);
  $('#selectAllAgents').addEventListener('click', () => {
    const targets = boxTargets();
    const select = targets.some(input => !input.checked);
    targets.forEach(input => { input.checked = select; });
    updateTargetCount();
  });
  $('#dispatchTargets').addEventListener('change', updateTargetCount);
  $('#openSidebar').addEventListener('click', () => $('#sidebar').classList.add('open'));
  $('#closeSidebar').addEventListener('click', () => $('#sidebar').classList.remove('open'));
  window.addEventListener('deltacodex:codex-event', handleCodexEvent);
  window.addEventListener('deltacodex:authenticated', () => { loadAgents(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAgents(); });
  document.addEventListener('keydown', event => {
    const target = event.target;
    const editing = target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
    if (!editing && event.key.toLowerCase() === 'n' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      $('#agentModal').classList.remove('hidden');
      $('#agentName').focus();
    }
  });
  state.refreshTimer = setInterval(() => { if (!document.hidden && D()?.auth) loadAgents(); }, 5000);
  setView('crew');
  if (D()?.auth) loadAgents();
  else $('#serverPulseLabel').textContent = 'LOCKED';
})();