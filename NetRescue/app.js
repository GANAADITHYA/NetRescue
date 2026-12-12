'use strict';

const $ = (id) => document.getElementById(id);
const ns = 'http://www.w3.org/2000/svg';
const SimEngine = window.NetRescue.SimEngine;

const key = (a, b) => [a, b].sort().join('|');

let engine = new SimEngine();
let inspectedRouter = 'R1';
let selectedTarget = 'n:R1';
let activePage = 'simulator';
let rafId = null;
let lastFrameTime = null;

function readRate() {
  return Math.max(1, Math.min(20, Math.floor(Number($('rate').value) || 1)));
}

function readDetectDelay() {
  return Math.max(0, Math.min(1000, Number($('detect-delay').value) || 0));
}

function readSpeed() {
  return Math.max(0.05, Number($('speed').value) || 1);
}

function stopLoop() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  lastFrameTime = null;
}

function startLoop() {
  if (rafId !== null) return;
  lastFrameTime = performance.now();

  const frame = (now) => {
    if (!engine.running) {
      rafId = null;
      lastFrameTime = null;
      render();
      return;
    }
    const dtWall = Math.min(100, Math.max(0, now - lastFrameTime));
    lastFrameTime = now;
    const dtSim = dtWall * readSpeed();
    engine.advanceTo(engine.simTime + dtSim);
    render();
    rafId = requestAnimationFrame(frame);
  };

  rafId = requestAnimationFrame(frame);
}

function switchPage(pageId) {
  activePage = pageId;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === pageId);
  });
  document.querySelectorAll('.page').forEach((sec) => {
    sec.classList.toggle('active', sec.id === 'page-' + pageId);
  });
  render();
}

function populateOptions() {
  const nodes = engine.nodes;
  const edges = engine.edges;
  for (const id of ['src', 'dst', 'from', 'to', 'target', 'cong', 'inspect-router']) {
    const el = $(id);
    const old = el.value;
    let values;
    if (id === 'target') {
      values = [
        ...nodes.map((n) => ['n:' + n.id, 'Router ' + n.id]),
        ...edges.map((e) => ['e:' + key(e.a, e.b), 'Link ' + e.a + ' – ' + e.b])
      ];
    } else if (id === 'cong') {
      values = edges.map((e) => [key(e.a, e.b), e.a + ' – ' + e.b]);
    } else if (id === 'inspect-router') {
      values = nodes.map((n) => [n.id, 'Router ' + n.id]);
    } else {
      values = nodes.map((n) => [n.id, n.id]);
    }
    el.replaceChildren(...values.map(([v, t]) => new Option(t, v)));
    if (values.some((v) => v[0] === old)) el.value = old;
  }

  if (!nodes.some((n) => n.id === inspectedRouter)) {
    inspectedRouter = nodes[0]?.id || '';
  }
  if (inspectedRouter) {
    $('inspect-router').value = inspectedRouter;
  }

  const targetOptions = Array.from($('target').options).map((o) => o.value);
  if (!targetOptions.includes(selectedTarget)) {
    selectedTarget = nodes[0] ? 'n:' + nodes[0].id : '';
  }
  if (selectedTarget) {
    $('target').value = selectedTarget;
  }
}

function svg(tag, attrs, parent = $('graph')) {
  const e = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent.append(e);
  return e;
}

function pathEdges(p) {
  return p.slice(1).map((n, i) => engine.findEdge(p[i], n)).filter(Boolean);
}

function selectTarget(val) {
  selectedTarget = val;
  $('target').value = val;
  if (val.startsWith('n:')) {
    const id = val.slice(2);
    inspectedRouter = id;
    $('inspect-router').value = id;
  } else if (val.startsWith('e:')) {
    const k = val.slice(2);
    const edge = engine.edges.find((e) => key(e.a, e.b) === k);
    if (edge) {
      $('cong').value = k;
      $('from').value = edge.a;
      $('to').value = edge.b;
      $('weight').value = edge.w;
      $('cap').value = edge.cap;
    }
  }
  render();
}

function renderSelectedElement() {
  const badge = $('selected-badge');
  const box = $('selected-details');

  if (selectedTarget.startsWith('e:')) {
    const k = selectedTarget.slice(2);
    const edge = engine.edges.find((e) => key(e.a, e.b) === k);
    if (!edge) {
      badge.textContent = 'None';
      box.textContent = 'Select a router or link on the topology canvas.';
      return;
    }
    const isUp = engine.usable(edge);
    badge.className = 'badge ' + (isUp ? 'badge-blue' : 'badge-red');
    badge.textContent = 'Link ' + edge.a + ' – ' + edge.b;

    const load = engine.getCurrentLinkLoad(edge);
    box.replaceChildren();
    const info = document.createElement('div');
    info.innerHTML =
      '<div><strong>State:</strong> ' +
      (isUp ? 'Active' : 'Failed') +
      (edge.bg > 0 ? ' (Congested)' : '') +
      '</div>' +
      '<div><strong>Latency:</strong> ' +
      edge.w +
      ' ms · <strong>Capacity:</strong> ' +
      edge.cap +
      ' pkt/s</div>' +
      '<div><strong>Current load:</strong> ' +
      load +
      ' / ' +
      edge.cap +
      ' pkt/s</div>';

    const actions = document.createElement('div');
    actions.className = 'form-row-2';
    actions.style.marginTop = '8px';

    const failBtn = document.createElement('button');
    failBtn.className = 'btn-sm btn-danger';
    failBtn.textContent = edge.up ? 'Fail Link' : 'Restore Link';
    failBtn.onclick = () => {
      engine.failureDetectionDelay = readDetectDelay();
      engine.toggleTargetFailure('e:' + k);
      render();
    };

    const congBtn = document.createElement('button');
    congBtn.className = 'btn-sm';
    congBtn.textContent = edge.bg ? 'Clear Congestion' : 'Add Congestion';
    congBtn.onclick = () => {
      engine.toggleCongestion(k);
      render();
    };

    actions.append(failBtn, congBtn);
    box.append(info, actions);
    return;
  }

  const rid = selectedTarget.startsWith('n:') ? selectedTarget.slice(2) : inspectedRouter;
  const node = engine.nodes.find((n) => n.id === rid) || engine.nodes[0];
  if (!node) {
    badge.textContent = 'None';
    box.textContent = 'No routers in topology.';
    return;
  }

  badge.className = 'badge ' + (node.up ? 'badge-blue' : 'badge-red');
  badge.textContent = 'Router ' + node.id;

  const linksCount = engine.edges.filter((e) => e.a === node.id || e.b === node.id).length;
  const activeLinksCount = engine.edges.filter(
    (e) => (e.a === node.id || e.b === node.id) && engine.usable(e)
  ).length;
  const changedCount = Object.values(node.routingTable || {}).filter((r) => r.changed).length;

  box.replaceChildren();
  const info = document.createElement('div');
  info.innerHTML =
    '<div><strong>State:</strong> ' +
    (node.up ? 'Operational' : 'Failed') +
    '</div>' +
    '<div><strong>Interfaces:</strong> ' +
    activeLinksCount +
    ' / ' +
    linksCount +
    ' active</div>' +
    '<div><strong>Routing table:</strong> ' +
    changedCount +
    (changedCount === 1 ? ' changed entry' : ' changed entries') +
    '</div>';

  const actions = document.createElement('div');
  actions.className = 'form-row-2';
  actions.style.marginTop = '8px';

  const failBtn = document.createElement('button');
  failBtn.className = 'btn-sm btn-danger';
  failBtn.textContent = node.up ? 'Fail Router' : 'Restore Router';
  failBtn.onclick = () => {
    engine.failureDetectionDelay = readDetectDelay();
    engine.toggleTargetFailure('n:' + node.id);
    render();
  };

  const rtBtn = document.createElement('button');
  rtBtn.className = 'btn-sm';
  rtBtn.textContent = 'View Table';
  rtBtn.onclick = () => {
    inspectedRouter = node.id;
    $('inspect-router').value = node.id;
    switchPage('routing');
  };

  actions.append(failBtn, rtBtn);
  box.append(info, actions);
}

function renderTopology() {
  const g = $('graph');
  g.replaceChildren();
  const nodes = engine.nodes;
  const edges = engine.edges;
  const route = engine.route;
  const active = new Set(pathEdges(route).map((e) => key(e.a, e.b)));

  for (const e of edges) {
    const a = nodes.find((n) => n.id === e.a);
    const b = nodes.find((n) => n.id === e.b);
    if (!a || !b) continue;
    const k = key(e.a, e.b);
    const isSelected = selectedTarget === 'e:' + k;
    const isUsable = engine.usable(e);
    const isActive = active.has(k);

    if (isSelected) {
      svg('line', {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        stroke: '#2563eb',
        'stroke-width': 9,
        'stroke-opacity': 0.28,
        'stroke-linecap': 'round'
      });
    }

    const stroke = !isUsable
      ? '#dc2626'
      : e.bg > 0
        ? '#d97706'
        : isActive
          ? '#16a34a'
          : isSelected
            ? '#2563eb'
            : '#94a3b8';

    const line = svg('line', {
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      stroke,
      'stroke-width': isActive ? 4 : isSelected ? 3.5 : 2.5,
      'stroke-dasharray': isUsable ? '' : '7 5',
      'stroke-linecap': 'round',
      cursor: 'pointer'
    });
    line.onclick = () => selectTarget('e:' + k);

    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2 - 9;
    const labelBg = svg('rect', {
      x: mx - 20,
      y: my - 10,
      width: 40,
      height: 15,
      rx: 4,
      fill: '#ffffff',
      'fill-opacity': 0.9,
      stroke: isSelected ? '#2563eb' : '#e2e8f0',
      'stroke-width': 1
    });
    labelBg.style.pointerEvents = 'none';

    const text = svg('text', {
      x: mx,
      y: my + 1,
      fill: !isUsable ? '#dc2626' : '#475569',
      'font-size': 11,
      'font-weight': 600,
      'text-anchor': 'middle'
    });
    text.style.pointerEvents = 'none';
    text.textContent = e.w + ' ms';
  }

  for (const n of nodes) {
    const group = svg('g', { cursor: 'pointer' });
    group.onclick = () => selectTarget('n:' + n.id);
    const isSelected = selectedTarget === 'n:' + n.id;

    if (isSelected) {
      svg(
        'rect',
        {
          x: n.x - 34,
          y: n.y - 28,
          width: 68,
          height: 56,
          rx: 12,
          fill: '#2563eb',
          'fill-opacity': 0.12,
          stroke: '#2563eb',
          'stroke-width': 2
        },
        group
      );
    }

    svg(
      'rect',
      {
        x: n.x - 28,
        y: n.y - 22,
        width: 56,
        height: 44,
        rx: 8,
        fill: n.up ? '#ffffff' : '#fef2f2',
        stroke: !n.up ? '#dc2626' : isSelected ? '#2563eb' : '#64748b',
        'stroke-width': isSelected ? 2.5 : 1.75
      },
      group
    );

    const t = svg(
      'text',
      {
        x: n.x,
        y: n.y + 5,
        fill: n.up ? '#0f172a' : '#b91c1c',
        'text-anchor': 'middle',
        'font-size': 13,
        'font-weight': 600
      },
      group
    );
    t.textContent = n.id;
  }

  // Display packet movement ONLY when the simulation is running
  if (engine.running) {
    for (const cm of engine.controlVisuals) {
      const fromNode = nodes.find((n) => n.id === cm.from);
      const toNode = nodes.find((n) => n.id === cm.to);
      if (!fromNode || !toNode) continue;

      const span = Math.max(1, cm.arriveAt - cm.sentAt);
      const progress = Math.max(0, Math.min(1, (engine.simTime - cm.sentAt) / span));
      const cx = fromNode.x + (toNode.x - fromNode.x) * progress;
      const cy = fromNode.y + (toNode.y - fromNode.y) * progress;
      const fade =
        engine.simTime > cm.arriveAt
          ? Math.max(0, 1 - (engine.simTime - cm.arriveAt) / 220)
          : 1;
      if (fade <= 0) continue;

      const r = 6;
      svg('polygon', {
        points: `${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`,
        fill: cm.type === 'LSA' ? '#2563eb' : '#d97706',
        stroke: '#ffffff',
        'stroke-width': 1.5,
        opacity: fade.toFixed(2)
      });
    }

    for (const pkt of engine.inFlightPackets.values()) {
      if (!pkt.inFlight) continue;
      const fromNode = nodes.find((n) => n.id === pkt.inFlight.from);
      const toNode = nodes.find((n) => n.id === pkt.inFlight.to);
      if (!fromNode || !toNode) continue;

      const span = Math.max(1, pkt.inFlight.arriveAt - pkt.inFlight.departAt);
      const progress = Math.max(0, Math.min(1, (engine.simTime - pkt.inFlight.departAt) / span));
      const cx = fromNode.x + (toNode.x - fromNode.x) * progress;
      const cy = fromNode.y + (toNode.y - fromNode.y) * progress;

      svg('circle', {
        cx,
        cy,
        r: 5.5,
        fill: '#16a34a',
        stroke: '#ffffff',
        'stroke-width': 2
      });
    }
  }
}

function renderRoutingPage() {
  const container = $('routing-table');
  const summary = $('rt-summary');
  const router = engine.nodes.find((n) => n.id === inspectedRouter) || engine.nodes[0];

  if (!router) {
    container.innerHTML = '<div class="empty-state">No routers available in the topology.</div>';
    summary.textContent = '';
  } else {
    const entries = Object.values(router.routingTable || {});
    const changedCount = entries.filter((e) => e.changed).length;
    const protoName =
      engine.protocol === 'link-state' ? 'Link State (Dijkstra)' : 'Distance Vector (Bellman-Ford)';
    summary.textContent =
      'Router ' +
      router.id +
      ' · ' +
      (router.up ? 'Operational' : 'Failed') +
      ' · ' +
      protoName +
      ' · ' +
      changedCount +
      (changedCount === 1 ? ' changed entry' : ' changed entries');

    if (!entries.length) {
      container.innerHTML = '<div class="empty-state">Routing table has not been computed yet.</div>';
    } else {
      const table = document.createElement('table');
      table.innerHTML =
        '<tr><th>Destination</th><th>Next Hop</th><th>Routing Cost</th><th>Hop Count</th><th>Status</th></tr>';

      for (const entry of entries) {
        const tr = table.insertRow();
        if (entry.changed) tr.className = 'rt-changed';

        tr.insertCell().textContent = entry.destination;
        tr.insertCell().textContent =
          entry.status === 'LOCAL'
            ? entry.destination + ' (self)'
            : entry.nextHop || '—';
        tr.insertCell().textContent = Number.isFinite(entry.totalCost)
          ? Number.isInteger(entry.totalCost)
            ? entry.totalCost + ' ms'
            : entry.totalCost.toFixed(1) + ' ms'
          : '∞';
        tr.insertCell().textContent =
          entry.hopCount === null || entry.hopCount === undefined
            ? '—'
            : String(entry.hopCount);

        const statusCell = tr.insertCell();
        const badge = document.createElement('span');
        badge.className =
          'badge ' +
          (entry.status === 'ACTIVE'
            ? 'badge-green'
            : entry.status === 'LOCAL'
              ? 'badge-blue'
              : 'badge-red');
        badge.textContent = entry.status;
        statusCell.append(badge);

        if (entry.changed) {
          const chg = document.createElement('span');
          chg.className = 'badge badge-amber';
          chg.style.marginLeft = '6px';
          chg.textContent = 'Changed';
          statusCell.append(chg);

          if (entry.changeNote) {
            const note = document.createElement('span');
            note.className = 'rt-note';
            note.textContent = entry.changeNote;
            statusCell.append(note);
          }
        }
      }
      container.replaceChildren(table);
    }
  }

  // Protocol Information
  const protoBadge = $('proto-badge');
  const protoInfo = $('protocol-info');
  if (engine.protocol === 'link-state') {
    protoBadge.textContent = 'Link State (Dijkstra)';
    protoInfo.innerHTML =
      '<ul class="info-list">' +
      '<li><strong>Mechanism:</strong> Routers flood Link State Advertisements (LSAs) with sequence numbers to build an identical topology database (LSDB).</li>' +
      '<li><strong>Path computation:</strong> Each router independently executes Dijkstra\'s Shortest Path First algorithm on its LSDB.</li>' +
      '<li><strong>Current policy:</strong> ' +
      (engine.policy === 'adaptive'
        ? 'Congestion-aware (penalizes background load).'
        : 'Shortest latency (base link ms).') +
      '</li></ul>';
  } else {
    protoBadge.textContent = 'Distance Vector (Bellman-Ford)';
    protoInfo.innerHTML =
      '<ul class="info-list">' +
      '<li><strong>Mechanism:</strong> Routers share distance vectors only with direct neighbors via periodic (4 s) and triggered updates.</li>' +
      '<li><strong>Loop prevention:</strong> Uses Split Horizon with Poison Reverse, route invalidation, and a maximum hop limit of 15.</li>' +
      '<li><strong>Current policy:</strong> ' +
      (engine.policy === 'adaptive'
        ? 'Congestion-aware (penalizes background load).'
        : 'Shortest latency (base link ms).') +
      '</li></ul>';
  }

  // Routing Update Events
  const rLogs = engine.routingLogs || [];
  $('routing-log-count').textContent = rLogs.length + (rLogs.length === 1 ? ' update' : ' updates');
  const logContainer = $('routing-logs');
  if (!rLogs.length) {
    logContainer.innerHTML =
      '<div class="empty-state">No routing update events recorded yet. Trigger a link failure, restoration, or topology change to inspect protocol convergence.</div>';
  } else {
    logContainer.replaceChildren(
      ...rLogs.slice(0, 60).map((e) => {
        const row = document.createElement('div');
        row.className = 'log-line';
        row.textContent = 't=' + e.simTime.toFixed(1) + ' ms · ' + e.message;
        return row;
      })
    );
  }
}

function drawThroughputChart() {
  const wrap = $('throughput-wrap');
  const history = engine.getThroughputHistory(30);
  const hasTraffic = engine.stats.sent > 0 || history.some((v) => v > 0);
  $('throughput').textContent = 'Latest: ' + (history.at(-1) || 0) + ' pkt/s';

  let g = $('chart');
  if (!hasTraffic) {
    if (g) g.style.display = 'none';
    let empty = wrap.querySelector('.empty-state');
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Start the simulation to record delivered throughput per simulated second.';
      wrap.append(empty);
    }
    return;
  }

  const existingEmpty = wrap.querySelector('.empty-state');
  if (existingEmpty) existingEmpty.remove();
  if (g) {
    g.style.display = 'block';
    g.replaceChildren();
    const max = Math.max(1, ...history);
    for (let row = 0; row <= 3; row++) {
      const y = 20 + (row * 130) / 3;
      svg('line', { x1: 12, y1: y, x2: 788, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }, g);
    }
    for (let i = 0; i < history.length; i++) {
      const h = (history[i] / max) * 130;
      svg(
        'rect',
        {
          x: 16 + i * 25,
          y: 150 - h,
          width: 17,
          height: h,
          rx: 3,
          fill: '#2563eb'
        },
        g
      );
    }
  }
}

function drawDelayChart() {
  const wrap = $('delay-chart-wrap');
  const delivered = engine.packets.filter((p) => p.status === 'DELIVERED').slice(0, 30).reverse();
  const g = $('delay-chart');

  if (!delivered.length) {
    $('delay-chart-summary').textContent = 'No delivered packets yet';
    if (g) g.style.display = 'none';
    let empty = wrap.querySelector('.empty-state');
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'End-to-end packet latency samples will appear here once packets are delivered.';
      wrap.append(empty);
    }
    return;
  }

  const existingEmpty = wrap.querySelector('.empty-state');
  if (existingEmpty) existingEmpty.remove();
  g.style.display = 'block';
  g.replaceChildren();

  const delays = delivered.map((p) => p.delay);
  const max = Math.max(10, ...delays);
  const avg = delays.reduce((s, d) => s + d, 0) / delays.length;
  $('delay-chart-summary').textContent =
    'Last ' + delays.length + ' delivered · Avg ' + avg.toFixed(1) + ' ms';

  for (let row = 0; row <= 3; row++) {
    const y = 20 + (row * 130) / 3;
    svg('line', { x1: 12, y1: y, x2: 788, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }, g);
  }
  for (let i = 0; i < delays.length; i++) {
    const h = (delays[i] / max) * 130;
    svg(
      'rect',
      {
        x: 16 + i * 25,
        y: 150 - h,
        width: 17,
        height: h,
        rx: 3,
        fill: '#16a34a'
      },
      g
    );
  }
}

function renderAnalysisPage() {
  const sent = engine.stats.sent;
  const delivered = engine.stats.delivered;
  const lost = engine.stats.lost;
  const ratio = sent ? (100 * delivered) / sent : 0;
  const lossPct = sent ? (100 * lost) / sent : 0;
  const meanLatency = delivered ? engine.stats.totalDelay / delivered : 0;

  $('pa-delivery').textContent = delivered + ' / ' + sent;
  $('pa-ratio').textContent = 'Delivery ratio: ' + ratio.toFixed(1) + '%';
  $('pa-loss').textContent = lossPct.toFixed(1) + '%';
  $('pa-lost-count').textContent = lost + (lost === 1 ? ' packet dropped' : ' packets dropped');
  $('pa-latency').textContent = meanLatency.toFixed(1) + ' ms';
  $('pa-recovery').textContent =
    engine.stats.lastConvergenceMs === null ? '—' : engine.stats.lastConvergenceMs.toFixed(1) + ' ms';
  $('pa-algo-time').textContent =
    'Algo CPU time: ' +
    (engine.stats.lastAlgoExecMs === null ? '—' : engine.stats.lastAlgoExecMs.toFixed(3) + ' ms');
  $('control-count').textContent = String(engine.stats.controlMessages);
  $('control-split').textContent =
    engine.stats.lsaMessages + ' LSA · ' + engine.stats.dvMessages + ' DV';

  drawThroughputChart();
  drawDelayChart();

  // Failure recovery & convergence history
  const recList = engine.recoveryHistory || [];
  $('recovery-count').textContent = recList.length + (recList.length === 1 ? ' event' : ' events');
  const recBox = $('recovery-history');
  if (!recList.length) {
    recBox.innerHTML =
      '<div class="empty-state">No failure or topology convergence events recorded yet.</div>';
  } else {
    const table = document.createElement('table');
    table.innerHTML =
      '<tr><th>Event</th><th>Protocol</th><th>Sim Time</th><th>Convergence</th><th>Algo CPU</th></tr>';
    for (const r of recList) {
      const tr = table.insertRow();
      tr.insertCell().textContent = r.reason;
      tr.insertCell().textContent = r.protocol === 'link-state' ? 'Link State' : 'Distance Vector';
      tr.insertCell().textContent = r.startTime.toFixed(1) + ' ms';
      tr.insertCell().textContent = r.convergenceTimeMs.toFixed(1) + ' ms';
      tr.insertCell().textContent = r.algoExecMs.toFixed(3) + ' ms';
    }
    recBox.replaceChildren(table);
  }

  // Link telemetry
  const linkTable = document.createElement('table');
  linkTable.innerHTML = '<tr><th>Link</th><th>State</th><th>Load / Capacity</th></tr>';
  for (const e of engine.edges) {
    const tr = linkTable.insertRow();
    tr.insertCell().textContent = e.a + ' – ' + e.b;
    const stCell = tr.insertCell();
    const b = document.createElement('span');
    b.className = 'badge ' + (engine.usable(e) ? (e.bg ? 'badge-amber' : 'badge-green') : 'badge-red');
    b.textContent = !engine.usable(e) ? 'DOWN' : e.bg ? 'CONGESTED' : 'UP';
    stCell.append(b);
    tr.insertCell().textContent = engine.getCurrentLinkLoad(e) + ' / ' + e.cap + ' pkt/s';
  }
  $('links').replaceChildren(linkTable);

  // Packet trace
  $('pkt-summary').textContent =
    engine.stats.sent + ' total · ' + engine.inFlightPackets.size + ' in flight';
  const pktBox = $('packets');
  const recent = engine.packets.slice(0, 20);
  if (!recent.length) {
    pktBox.innerHTML =
      '<div class="empty-state">No packets generated yet. Click Start or Step on the Simulator page.</div>';
  } else {
    const pktTable = document.createElement('table');
    pktTable.innerHTML =
      '<tr><th>Packet ID</th><th>Src → Dst</th><th>Size</th><th>TTL</th><th>Created</th><th>Path</th><th>Status</th></tr>';
    for (const pkt of recent) {
      const tr = pktTable.insertRow();
      tr.insertCell().textContent = pkt.id;
      tr.insertCell().textContent = pkt.source + ' → ' + pkt.destination;
      tr.insertCell().textContent = pkt.size + ' B';
      tr.insertCell().textContent = String(pkt.ttl);
      tr.insertCell().textContent = pkt.createdAt.toFixed(1) + ' ms';
      tr.insertCell().textContent = pkt.path.join(' → ');

      const stCell = tr.insertCell();
      const b = document.createElement('span');
      if (pkt.status === 'DELIVERED') {
        b.className = 'badge badge-green';
        b.textContent = 'Delivered (' + pkt.delay.toFixed(1) + ' ms)';
      } else if (pkt.status === 'IN_FLIGHT') {
        b.className = 'badge badge-blue';
        b.textContent = 'In Flight';
      } else {
        b.className = 'badge badge-red';
        b.textContent = 'Dropped (' + (pkt.dropReason || 'ERR') + ')';
      }
      stCell.append(b);
    }
    pktBox.replaceChildren(pktTable);
  }
}

function renderLogs() {
  const logs = engine.events || [];
  $('log-count').textContent = '(' + logs.length + (logs.length === 1 ? ' event)' : ' events)');
  const el = $('logs');
  if (!logs.length) {
    el.textContent = 'No simulation events recorded yet.';
    return;
  }
  el.replaceChildren(
    ...logs.slice(0, 100).map((e) => {
      const d = document.createElement('div');
      const tag = e.category === 'routing' ? '[CTRL] ' : e.category === 'packet' ? '[PKT]  ' : '[SYS]  ';
      d.textContent = 't=' + e.simTime.toFixed(1).padStart(7, ' ') + ' ms  ' + tag + e.message;
      return d;
    })
  );
}

function render() {
  const route = engine.route;
  const sent = engine.stats.sent;
  const delivered = engine.stats.delivered;
  const ratio = sent ? (100 * delivered) / sent : 0;
  const lossPct = sent ? (100 * engine.stats.lost) / sent : 0;
  const meanLatency = delivered ? engine.stats.totalDelay / delivered : 0;

  // Header indicators
  $('sim-clock').textContent = 't = ' + engine.simTime.toFixed(1) + ' ms';
  const convBadge = $('conv-badge');
  const isConverging = Boolean(engine.activeConvergence || engine.inFlightTriggered > 0);
  convBadge.className = 'badge ' + (isConverging ? 'badge-amber' : 'badge-green');
  convBadge.textContent = isConverging ? 'Converging' : 'Converged';

  const statusEl = $('status');
  if (!route.length) {
    statusEl.className = 'badge badge-red';
    statusEl.textContent = 'Unreachable';
  } else if (engine.running) {
    statusEl.className = 'badge badge-green';
    statusEl.textContent = 'Running';
  } else if (engine.paused) {
    statusEl.className = 'badge badge-amber';
    statusEl.textContent = 'Paused';
  } else {
    statusEl.className = 'badge badge-blue';
    statusEl.textContent = 'Ready';
  }

  // Toolbar Start / Pause / Resume visibility & state
  const startBtn = $('start');
  const stopBtn = $('stop');
  const resumeBtn = $('resume');
  if (engine.paused && engine.trafficActive && !engine.running) {
    startBtn.style.display = 'none';
    resumeBtn.style.display = 'inline-block';
    resumeBtn.disabled = false;
    stopBtn.disabled = true;
  } else {
    startBtn.style.display = 'inline-block';
    startBtn.disabled = engine.running || engine.trafficActive;
    resumeBtn.style.display = 'none';
    resumeBtn.disabled = true;
    stopBtn.disabled = !engine.running;
  }

  // Network alert banner
  const alertEl = $('network-alert');
  const alertText = $('network-alert-text');
  if (!route.length) {
    alertEl.className = 'alert-banner alert-red show';
    alertText.textContent =
      'Network unreachable: No valid path from ' +
      engine.src +
      ' to ' +
      engine.dst +
      '. Restore failed components or add links to resume delivery.';
  } else if (isConverging) {
    alertEl.className = 'alert-banner alert-amber show';
    alertText.textContent =
      'Routing convergence in progress (' +
      (engine.protocol === 'link-state' ? 'LSA flooding & SPF' : 'Bellman-Ford neighbor updates') +
      ')…';
  } else {
    alertEl.className = 'alert-banner';
  }

  // Simulator page essential metrics
  $('route').textContent = route.join(' → ') || 'Unreachable';
  $('cost').textContent =
    'Base path latency: ' + pathEdges(route).reduce((s, e) => s + e.w, 0) + ' ms';
  $('delivery-ratio').textContent = ratio.toFixed(1) + '%';
  $('delivery').textContent = delivered + ' / ' + sent + ' packets';
  $('latency').textContent = meanLatency.toFixed(1) + ' ms';
  $('loss').textContent = lossPct.toFixed(1) + '% packet loss';
  $('recovery').textContent =
    engine.stats.lastConvergenceMs === null ? '—' : engine.stats.lastConvergenceMs.toFixed(1) + ' ms';
  $('algo-time').textContent =
    'Algo CPU: ' +
    (engine.stats.lastAlgoExecMs === null ? '—' : engine.stats.lastAlgoExecMs.toFixed(3) + ' ms');

  const nextEvt = engine.queue.peek();
  $('next-event').textContent = nextEvt
    ? 'Queue: ' + engine.queue.size + ' · Next: ' + nextEvt.type + ' @ ' + nextEvt.time.toFixed(1) + ' ms'
    : 'Queue: empty';

  renderTopology();
  renderSelectedElement();
  renderLogs();

  if (activePage === 'routing') {
    renderRoutingPage();
  } else if (activePage === 'analysis') {
    renderAnalysisPage();
  }
}

function resetSimulation() {
  stopLoop();
  engine.reset({
    protocol: $('protocol').value,
    policy: $('policy').value,
    rate: readRate(),
    failureDetectionDelay: readDetectDelay()
  });
  inspectedRouter = 'R1';
  selectedTarget = 'n:R1';
  populateOptions();
  $('src').value = 'R1';
  $('dst').value = 'R6';
  $('inspect-router').value = inspectedRouter;
  $('target').value = selectedTarget;
  render();
}

// Navigation tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.onclick = () => switchPage(btn.dataset.page);
});

// Collapsible configuration drawer
$('toggle-config').onclick = () => {
  const ws = $('sim-workspace');
  const collapsed = ws.classList.toggle('config-collapsed');
  $('toggle-config').textContent = collapsed ? 'Show Configuration' : 'Hide Configuration';
};

// Playback & controls
$('start').onclick = () => {
  engine.src = $('src').value;
  engine.dst = $('dst').value;
  engine.rate = readRate();
  engine.failureDetectionDelay = readDetectDelay();
  engine.startTraffic();
  startLoop();
  render();
};

$('stop').onclick = () => {
  engine.pause();
  stopLoop();
  render();
};

$('resume').onclick = () => {
  engine.resume();
  startLoop();
  render();
};

$('step').onclick = () => {
  if (engine.running) {
    engine.pause();
    stopLoop();
  }
  engine.src = $('src').value;
  engine.dst = $('dst').value;
  engine.rate = readRate();
  engine.failureDetectionDelay = readDetectDelay();
  engine.stepOnce();
  render();
};

$('reset').onclick = resetSimulation;

$('fail').onclick = () => {
  engine.failureDetectionDelay = readDetectDelay();
  engine.toggleTargetFailure($('target').value);
  render();
};

$('random').onclick = () => {
  engine.failureDetectionDelay = readDetectDelay();
  const targets = [
    ...engine.nodes.filter((n) => n.up).map((n) => 'n:' + n.id),
    ...engine.edges.filter((e) => engine.usable(e)).map((e) => 'e:' + key(e.a, e.b))
  ];
  if (targets.length) {
    const pick = targets[Math.floor(Math.random() * targets.length)];
    selectTarget(pick);
    engine.toggleTargetFailure(pick);
    render();
  }
};

$('restore').onclick = () => {
  engine.restoreAll();
  render();
};

$('load').onclick = () => {
  engine.toggleCongestion($('cong').value);
  render();
};

$('target').onchange = () => selectTarget($('target').value);

$('protocol').onchange = () => {
  engine.setProtocol($('protocol').value);
  render();
};

$('policy').onchange = () => {
  engine.setPolicy($('policy').value);
  render();
};

$('src').onchange = () => {
  engine.src = $('src').value;
  engine._refreshRouteState();
  render();
};

$('dst').onchange = () => {
  engine.dst = $('dst').value;
  engine._refreshRouteState();
  render();
};

$('rate').onchange = () => {
  engine.rate = readRate();
  render();
};

$('detect-delay').onchange = () => {
  engine.failureDetectionDelay = readDetectDelay();
};

$('inspect-router').onchange = () => {
  inspectedRouter = $('inspect-router').value;
  selectedTarget = 'n:' + inspectedRouter;
  $('target').value = selectedTarget;
  render();
};

$('addnode').onclick = () => {
  const id = $('nodeid').value.trim();
  if (
    !/^[A-Za-z0-9_-]{1,12}$/.test(id) ||
    engine.nodes.some((n) => n.id === id) ||
    engine.nodes.length >= 16
  ) {
    return alert('Use a unique ID (letters, digits, _ or -); maximum 16 routers.');
  }
  engine.addNode(id);
  populateOptions();
  selectTarget('n:' + id);
};

$('delnode').onclick = () => {
  const id = $('nodeid').value.trim();
  if (engine.nodes.length <= 2 || !engine.nodes.some((n) => n.id === id)) {
    return alert('Keep at least two routers and enter an existing ID.');
  }
  engine.removeNode(id);
  populateOptions();
  render();
};

$('addlink').onclick = () => {
  const a = $('from').value;
  const b = $('to').value;
  const w = Number($('weight').value);
  const cap = Number($('cap').value);
  if (
    a === b ||
    !Number.isFinite(w) ||
    w < 1 ||
    w > 1000 ||
    !Number.isInteger(cap) ||
    cap < 1 ||
    cap > 100
  ) {
    return alert('Choose distinct routers and valid latency/capacity.');
  }
  engine.upsertEdge(a, b, w, cap);
  populateOptions();
  selectTarget('e:' + key(a, b));
};

$('dellink').onclick = () => {
  engine.removeEdge($('from').value, $('to').value);
  populateOptions();
  render();
};

$('export').onclick = () => {
  const payload = {
    model: 'discrete-event packet simulation',
    protocol: engine.protocol,
    policy: engine.policy,
    simTimeMs: engine.simTime,
    failureDetectionDelayMs: engine.failureDetectionDelay,
    nodes: engine.nodes,
    edges: engine.edges.map(({ _txTimes, ...rest }) => rest),
    route: engine.route,
    inspectedRouter,
    stats: engine.stats,
    recoveryHistory: engine.recoveryHistory,
    throughputHistory: engine.getThroughputHistory(30),
    recentPackets: engine.packets.slice(0, 50),
    events: engine.events
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'netrescue-report.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// Initialize UI
populateOptions();
$('src').value = 'R1';
$('dst').value = 'R6';
$('inspect-router').value = inspectedRouter;
$('target').value = selectedTarget;
render();
