(function (global) {
  'use strict';

  const EventQueue = global.NetRescue?.EventQueue || require('./event-queue.js').EventQueue;
  const RT = global.NetRescue?.RoutingTable || require('./routing-table.js');
  const Protocols = global.NetRescue?.Protocols || require('./protocols.js');

  const key = (a, b) => [a, b].sort().join('|');

  class SimEngine {
    constructor(options = {}) {
      this.queue = new EventQueue();
      this.onLog = options.onLog || (() => {});
      this.dvPeriodicIntervalMs = options.dvPeriodicIntervalMs || 4000;
      this.reset();
    }

    reset(config = {}) {
      this.queue.clear();
      this.simTime = 0;
      this.seq = 0;
      this.packetSeq = 0;
      this.controlSeq = 0;
      this.convSeq = 0;

      this.running = false;
      this.paused = false;
      this.trafficActive = false;

      this.protocol = config.protocol || this.protocol || 'link-state';
      this.policy = config.policy || this.policy || 'latency';
      this.src = config.src || 'R1';
      this.dst = config.dst || 'R6';
      this.rate = config.rate || 5;
      this.packetSize = config.packetSize || 512;
      this.defaultTtl = config.defaultTtl || 16;
      this.failureDetectionDelay =
        config.failureDetectionDelay !== undefined ? config.failureDetectionDelay : 25;

      this.nodes = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'].map((id, i) => ({
        id,
        x: [85, 290, 510, 290, 510, 715][i],
        y: [200, 85, 85, 315, 315, 200][i],
        up: true,
        routingTable: {}
      }));

      this.edges = [
        [0, 1, 10],
        [1, 2, 10],
        [2, 5, 10],
        [0, 3, 15],
        [3, 4, 15],
        [4, 5, 15],
        [1, 3, 20],
        [2, 4, 20]
      ].map(([a, b, w]) => ({
        a: this.nodes[a].id,
        b: this.nodes[b].id,
        w,
        cap: 10,
        up: true,
        bg: 0,
        _txTimes: []
      }));

      this.stats = {
        sent: 0,
        delivered: 0,
        lost: 0,
        totalDelay: 0,
        controlMessages: 0,
        lsaMessages: 0,
        dvMessages: 0,
        lastAlgoExecMs: null,
        totalAlgoExecMs: 0,
        lastConvergenceMs: null,
        lastOutageMs: null
      };

      this.events = [];
      this.routingLogs = [];
      this.packets = [];
      this.inFlightPackets = new Map();
      this.controlVisuals = [];
      this.throughputBuckets = new Map();
      this.recoveryHistory = [];
      this.activeConvergence = null;
      this.inFlightTriggered = 0;
      this.outageStartTime = null;
      this.periodicDvScheduled = false;
      this.genScheduled = false;

      const initRes = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        false
      );
      this.stats.lastAlgoExecMs = initRes.execMs;
      this.stats.totalAlgoExecMs += initRes.execMs;
      this.route = this.computeActiveForwardingPath();
      this._logEvent('Topology initialized (' + this._protocolLabel() + ')');
      if (this.route.length) {
        this._logEvent('Route selected: ' + this.route.join(' → '));
      }
    }

    _protocolLabel() {
      return this.protocol === 'link-state'
        ? 'Link State (Dijkstra)'
        : 'Distance Vector (Bellman-Ford)';
    }

    _logEvent(message, category = 'system') {
      const entry = {
        simTime: Number(this.simTime.toFixed(2)),
        wallTime: new Date().toISOString(),
        category,
        message
      };
      this.events.unshift(entry);
      if (this.events.length > 300) this.events.length = 300;
      if (category === 'routing') {
        this.routingLogs.unshift(entry);
        if (this.routingLogs.length > 200) this.routingLogs.length = 200;
      }
      this.onLog(entry);
    }

    usable(e) {
      return (
        e.up &&
        Boolean(this.nodes.find((n) => n.id === e.a)?.up) &&
        Boolean(this.nodes.find((n) => n.id === e.b)?.up)
      );
    }

    cost(e) {
      return e.w * (this.policy === 'adaptive' ? 1 + (4 * e.bg) / e.cap : 1);
    }

    linkDelay(e) {
      return e.w * (1 + e.bg / e.cap);
    }

    findEdge(a, b) {
      const k = key(a, b);
      return this.edges.find((e) => key(e.a, e.b) === k) || null;
    }

    computeActiveForwardingPath() {
      return RT.forwardUsingRoutingTables(
        this.nodes,
        this.edges,
        this.src,
        this.dst,
        (e) => this.usable(e)
      );
    }

    _schedule(time, type, payload = {}) {
      const t = Math.max(this.simTime, time);
      const evt = {
        time: t,
        seq: ++this.seq,
        type,
        payload
      };
      this.queue.push(evt);
      return evt;
    }

    _cloneTable(table) {
      const copy = {};
      for (const [k, v] of Object.entries(table || {})) {
        copy[k] = { ...v };
      }
      return copy;
    }

    _beginConvergence(reason) {
      this.convSeq += 1;
      this.preConvergenceTables = new Map(
        this.nodes.map((n) => [n.id, this._cloneTable(n.routingTable)])
      );
      this.activeConvergence = {
        id: this.convSeq,
        reason,
        startTime: this.simTime,
        lastChangeTime: this.simTime,
        totalExecMs: 0,
        anyTableChanged: false
      };
    }

    _emitControlMessage(msg) {
      const edge = this.findEdge(msg.from, msg.to);
      if (!edge || !this.usable(edge)) return;

      // Coalesce rapid Distance Vector triggered-update bursts (RIP hold-off)
      if (msg.type === 'DV' && !msg.isPeriodic && !msg.fromCoalesceFlush) {
        const fromNode = this.nodes.find((n) => n.id === msg.from);
        if (fromNode) {
          const cooldown = 5;
          const lastSent = fromNode._lastDvTriggeredAt ?? -Infinity;
          const delta = this.simTime - lastSent;
          if (delta > 0 && delta < cooldown) {
            if (!fromNode._dvFlushPending) {
              fromNode._dvFlushPending = true;
              if (this.activeConvergence) this.inFlightTriggered += 1;
              this._schedule(lastSent + cooldown, 'ROUTING_UPDATE', {
                subtype: 'DV_TRIGGERED_FLUSH',
                routerId: fromNode.id,
                isTriggered: true
              });
            }
            return;
          }
          fromNode._lastDvTriggeredAt = this.simTime;
        }
      }

      const transitDelay = edge.w;
      const arriveAt = this.simTime + transitDelay;
      this.stats.controlMessages += 1;
      if (msg.type === 'LSA') this.stats.lsaMessages += 1;
      if (msg.type === 'DV') this.stats.dvMessages += 1;

      const isTriggered = !msg.isPeriodic;
      if (isTriggered && this.activeConvergence) {
        this.inFlightTriggered += 1;
      }

      const visual = {
        id: ++this.controlSeq,
        type: msg.type,
        from: msg.from,
        to: msg.to,
        sentAt: this.simTime,
        arriveAt,
        isPeriodic: Boolean(msg.isPeriodic)
      };
      this.controlVisuals.push(visual);
      if (this.controlVisuals.length > 80) {
        this.controlVisuals.shift();
      }

      this._schedule(arriveAt, 'ROUTING_UPDATE', {
        subtype: msg.type,
        from: msg.from,
        to: msg.to,
        lsa: msg.lsa,
        vector: msg.vector,
        isPeriodic: Boolean(msg.isPeriodic),
        isTriggered
      });
    }

    _checkConvergenceComplete() {
      if (!this.activeConvergence || this.inFlightTriggered > 0) return;

      // Preserve net table change highlights across multi-message convergence
      if (this.preConvergenceTables) {
        for (const n of this.nodes) {
          const pre = this.preConvergenceTables.get(n.id);
          if (pre && n.routingTable) {
            RT.markTableChanges(pre, n.routingTable);
          }
        }
        this.preConvergenceTables = null;
      }

      const conv = this.activeConvergence;
      const convDuration = Math.max(0, conv.lastChangeTime - conv.startTime);
      this.stats.lastConvergenceMs = convDuration;
      this.stats.lastAlgoExecMs = conv.totalExecMs;

      this.recoveryHistory.unshift({
        id: conv.id,
        reason: conv.reason,
        protocol: this.protocol,
        startTime: conv.startTime,
        convergedAt: conv.lastChangeTime,
        convergenceTimeMs: convDuration,
        algoExecMs: conv.totalExecMs
      });
      if (this.recoveryHistory.length > 50) this.recoveryHistory.length = 50;

      this._logEvent(
        'Converged (' +
          this._protocolLabel() +
          ') in ' +
          convDuration.toFixed(1) +
          ' ms sim time (algo CPU ' +
          conv.totalExecMs.toFixed(2) +
          ' ms)',
        'routing'
      );
      this.activeConvergence = null;
    }

    _refreshRouteState() {
      const before = this.route.join('>');
      this.route = this.computeActiveForwardingPath();
      const after = this.route.join('>');

      if (before !== after) {
        this._logEvent(
          this.route.length
            ? 'Route selected: ' + this.route.join(' → ')
            : 'No reachable route',
          'routing'
        );
      }

      if (!this.route.length && this.outageStartTime === null) {
        this.outageStartTime = this.simTime;
      } else if (this.route.length && this.outageStartTime !== null) {
        this.stats.lastOutageMs = this.simTime - this.outageStartTime;
        this.outageStartTime = null;
        this._logEvent(
          'Connectivity restored after ' + this.stats.lastOutageMs.toFixed(1) + ' ms outage',
          'routing'
        );
      }
    }

    startTraffic() {
      this.trafficActive = true;
      this.running = true;
      this.paused = false;
      if (!this.genScheduled) {
        this.genScheduled = true;
        this._schedule(this.simTime, 'PACKET_GENERATE', {});
      }
      if (this.protocol === 'distance-vector' && !this.periodicDvScheduled) {
        this.periodicDvScheduled = true;
        this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
          subtype: 'DV_PERIODIC'
        });
      }
      this._logEvent('Transmission started (' + this.rate + ' pkt/s)');
    }

    pause() {
      this.running = false;
      this.paused = true;
      this._logEvent('Simulation paused at t=' + this.simTime.toFixed(1) + ' ms');
    }

    resume() {
      if (!this.trafficActive) {
        this.startTraffic();
        return;
      }
      this.running = true;
      this.paused = false;
      this._logEvent('Simulation resumed at t=' + this.simTime.toFixed(1) + ' ms');
    }

    setProtocol(protocol) {
      if (this.protocol === protocol) return;
      this.protocol = protocol;
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      if (this.protocol === 'distance-vector' && this.trafficActive && !this.periodicDvScheduled) {
        this.periodicDvScheduled = true;
        this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
          subtype: 'DV_PERIODIC'
        });
      }
      this._logEvent('Switched routing protocol to ' + this._protocolLabel(), 'routing');
      this._refreshRouteState();
    }

    setPolicy(policy) {
      if (this.policy === policy) return;
      this.policy = policy;
      this._beginConvergence('Routing policy -> ' + policy);
      for (const n of this.nodes) {
        if (!n.up) continue;
        this.inFlightTriggered += 1;
        this._schedule(this.simTime, 'ROUTING_UPDATE', {
          subtype: 'LOCAL_RECOMPUTE',
          routerId: n.id,
          reason: 'policy-change',
          isTriggered: true
        });
      }
      if (!this.running && !this.paused) this.flushControlEvents();
      this._logEvent('Routing policy changed to ' + policy, 'routing');
    }

    toggleTargetFailure(targetValue) {
      if (!targetValue) return null;
      const isNode = targetValue.startsWith('n:');
      const id = targetValue.slice(2);

      if (isNode) {
        const node = this.nodes.find((n) => n.id === id);
        if (!node) return null;
        node.up = !node.up;

        if (!node.up) {
          // Physical failure occurs immediately; router itself dies immediately
          const downTable = RT.createDownTable(this.nodes);
          RT.markTableChanges(node.routingTable, downTable);
          node.routingTable = downTable;
          this._logEvent(
            'Router ' + id + ' failed (detection delay ' + this.failureDetectionDelay + ' ms)',
            'routing'
          );
          this._beginConvergence('Router ' + id + ' failure');

          const neighbors = this.edges
            .filter((e) => e.up && (e.a === id || e.b === id))
            .map((e) => (e.a === id ? e.b : e.a))
            .filter((nbrId) => this.nodes.find((n) => n.id === nbrId)?.up);

          for (const nbrId of neighbors) {
            this.inFlightTriggered += 1;
            this._schedule(this.simTime + this.failureDetectionDelay, 'FAILURE_DETECT', {
              routerId: nbrId,
              failedTarget: id,
              isTriggered: true
            });
          }
          if (neighbors.length === 0) {
            this._checkConvergenceComplete();
          }
        } else {
          this._logEvent('Router ' + id + ' restored', 'routing');
          this._beginConvergence('Router ' + id + ' restore');

          const neighbors = this.edges
            .filter((e) => e.up && (e.a === id || e.b === id))
            .map((e) => (e.a === id ? e.b : e.a))
            .filter((nbrId) => this.nodes.find((n) => n.id === nbrId)?.up);

          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: id,
            syncTargets: neighbors,
            isTriggered: true
          });
          for (const nbrId of neighbors) {
            this.inFlightTriggered += 1;
            this._schedule(this.simTime, 'LINK_RESTORE', {
              routerId: nbrId,
              syncTargets: [id],
              isTriggered: true
            });
          }
        }

        this._refreshRouteState();
        return node;
      }

      const edge = this.edges.find((e) => key(e.a, e.b) === id);
      if (!edge) return null;
      edge.up = !edge.up;

      if (!edge.up) {
        this._logEvent(
          'Link ' + edge.a + '–' + edge.b + ' failed (detection delay ' + this.failureDetectionDelay + ' ms)',
          'routing'
        );
        this._beginConvergence('Link ' + edge.a + '–' + edge.b + ' failure');

        const endpoints = [edge.a, edge.b].filter(
          (rid) => this.nodes.find((n) => n.id === rid)?.up
        );
        for (const rid of endpoints) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime + this.failureDetectionDelay, 'FAILURE_DETECT', {
            routerId: rid,
            failedTarget: edge.a + '–' + edge.b,
            isTriggered: true
          });
        }
        if (endpoints.length === 0) {
          this._checkConvergenceComplete();
        }
      } else {
        this._logEvent('Link ' + edge.a + '–' + edge.b + ' restored', 'routing');
        this._beginConvergence('Link ' + edge.a + '–' + edge.b + ' restore');

        const endpoints = [edge.a, edge.b].filter(
          (rid) => this.nodes.find((n) => n.id === rid)?.up
        );
        if (endpoints.length === 2) {
          this.inFlightTriggered += 2;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: edge.a,
            syncTargets: [edge.b],
            isTriggered: true
          });
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: edge.b,
            syncTargets: [edge.a],
            isTriggered: true
          });
        } else {
          this._checkConvergenceComplete();
        }
      }

      this._refreshRouteState();
      return edge;
    }

    restoreAll() {
      const previouslyDownNodes = this.nodes.filter((n) => !n.up).map((n) => n.id);
      const previouslyDownEdges = this.edges.filter((e) => !e.up);
      const hadBg = this.edges.some((e) => e.bg > 0);

      this.nodes.forEach((n) => (n.up = true));
      this.edges.forEach((e) => {
        e.up = true;
        e.bg = 0;
      });
      this._logEvent('All network components restored', 'routing');

      if (!previouslyDownNodes.length && !previouslyDownEdges.length && !hadBg) {
        return;
      }

      this._beginConvergence('Restore all components');
      const notifySet = new Set(previouslyDownNodes);
      for (const e of previouslyDownEdges) {
        notifySet.add(e.a);
        notifySet.add(e.b);
      }
      if (hadBg) {
        for (const n of this.nodes) notifySet.add(n.id);
      }

      for (const rid of notifySet) {
        const syncTargets = this.edges
          .filter((e) => e.up && (e.a === rid || e.b === rid))
          .map((e) => (e.a === rid ? e.b : e.a));
        this.inFlightTriggered += 1;
        this._schedule(this.simTime, 'LINK_RESTORE', {
          routerId: rid,
          syncTargets,
          isTriggered: true
        });
      }
      this._refreshRouteState();
    }

    toggleCongestion(edgeKey) {
      const e = this.edges.find((edge) => key(edge.a, edge.b) === edgeKey);
      if (!e) return null;
      e.bg = e.bg ? 0 : Math.ceil(e.cap * 0.8);
      this._logEvent('Background load ' + e.a + '–' + e.b + ': ' + e.bg + ' pkt/s', 'routing');

      this._beginConvergence('Congestion change on ' + e.a + '–' + e.b);
      const endpoints = [e.a, e.b].filter((rid) => this.nodes.find((n) => n.id === rid)?.up);
      for (const rid of endpoints) {
        this.inFlightTriggered += 1;
        this._schedule(this.simTime, 'ROUTING_UPDATE', {
          subtype: 'LOCAL_RECOMPUTE',
          routerId: rid,
          reason: 'congestion-change',
          isTriggered: true
        });
      }
      if (endpoints.length === 0) this._checkConvergenceComplete();
      if (!this.running && !this.paused) this.flushControlEvents();
      return e;
    }

    addNode(id) {
      const node = {
        id,
        x: 100 + ((this.nodes.length * 137) % 600),
        y: 65 + ((this.nodes.length * 73) % 270),
        up: true,
        routingTable: {}
      };
      this.nodes.push(node);
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      this._logEvent('Added router ' + id, 'routing');
      this._refreshRouteState();
      return node;
    }

    removeNode(id) {
      this.nodes = this.nodes.filter((n) => n.id !== id);
      this.edges = this.edges.filter((e) => e.a !== id && e.b !== id);
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      this._logEvent('Removed router ' + id, 'routing');
      this._refreshRouteState();
    }

    upsertEdge(a, b, w, cap) {
      const k = key(a, b);
      this.edges = this.edges.filter((e) => key(e.a, e.b) !== k);
      const edge = { a, b, w, cap, up: true, bg: 0, _txTimes: [] };
      this.edges.push(edge);
      this._beginConvergence('Link configured ' + a + '–' + b);
      for (const rid of [a, b]) {
        if (this.nodes.find((n) => n.id === rid)?.up) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: rid,
            syncTargets: [rid === a ? b : a],
            isTriggered: true
          });
        }
      }
      if (!this.running) this.flushControlEvents();
      this._logEvent('Link configured ' + a + '–' + b + ' (' + w + ' ms, cap ' + cap + ')', 'routing');
      this._refreshRouteState();
      return edge;
    }

    removeEdge(a, b) {
      const k = key(a, b);
      this.edges = this.edges.filter((e) => key(e.a, e.b) !== k);
      this._beginConvergence('Link removed ' + a + '–' + b);
      for (const rid of [a, b]) {
        if (this.nodes.find((n) => n.id === rid)?.up) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'FAILURE_DETECT', {
            routerId: rid,
            failedTarget: a + '–' + b,
            isTriggered: true
          });
        }
      }
      if (!this.running) this.flushControlEvents();
      this._logEvent('Link removed ' + a + '–' + b, 'routing');
      this._refreshRouteState();
    }

    /**
     * Advance simulation by at most one event (used for Single-Step control).
     * If traffic hasn't started and queue is empty, schedules the first packet.
     */
    stepOnce() {
      if (!this.queue.size) {
        if (!this.trafficActive) {
          this.trafficActive = true;
          this.paused = true;
          this.running = false;
          this.genScheduled = true;
          this._schedule(this.simTime, 'PACKET_GENERATE', {});
        } else {
          return null;
        }
      }
      const evt = this.queue.pop();
      if (!evt) return null;
      this.simTime = evt.time;
      this._processEvent(evt);
      this._pruneVisuals();
      return evt;
    }

    /**
     * Advance simulation clock up to `targetTime`, processing all events <= targetTime.
     */
    advanceTo(targetTime, maxEvents = 20000) {
      let processed = 0;

      while (this.queue.size && processed < maxEvents) {
        const next = this.queue.peek();
        if (next.time > targetTime) break;
        this.queue.pop();
        this.simTime = next.time;
        this._processEvent(next);
        processed++;
      }

      if (processed < maxEvents && targetTime > this.simTime) {
        this.simTime = targetTime;
      }
      this._pruneVisuals();
      return processed;
    }

    /**
     * Flush all currently queued triggered control events (useful in tests or immediate convergence).
     */
    flushControlEvents(maxEvents = 5000) {
      let count = 0;
      while (this.queue.size && count < maxEvents) {
        const next = this.queue.peek();
        if (
          next.type !== 'FAILURE_DETECT' &&
          next.type !== 'LINK_RESTORE' &&
          !(next.type === 'ROUTING_UPDATE' && next.payload.subtype !== 'DV_PERIODIC')
        ) {
          break;
        }
        this.queue.pop();
        this.simTime = next.time;
        this._processEvent(next);
        count++;
      }
      this._pruneVisuals();
      return count;
    }

    _pruneVisuals() {
      this.controlVisuals = this.controlVisuals.filter(
        (v) => this.simTime <= v.arriveAt + 220
      );
      for (const e of this.edges) {
        e._txTimes = e._txTimes.filter((t) => t > this.simTime - 1000);
      }
    }

    _processEvent(evt) {
      const p = evt.payload || {};

      switch (evt.type) {
        case 'PACKET_GENERATE': {
          this.genScheduled = false;
          if (!this.trafficActive) return;

          const pkt = {
            id: 'PKT-' + String(++this.packetSeq).padStart(4, '0'),
            source: this.src,
            destination: this.dst,
            size: this.packetSize,
            ttl: this.defaultTtl,
            createdAt: this.simTime,
            path: [this.src],
            currentRouter: this.src,
            status: 'IN_FLIGHT',
            dropReason: null,
            deliveredAt: null,
            inFlight: null
          };

          this.packets.unshift(pkt);
          if (this.packets.length > 150) this.packets.length = 150;
          this.stats.sent += 1;

          this.genScheduled = true;
          this._schedule(this.simTime + 1000 / this.rate, 'PACKET_GENERATE', {});

          const srcNode = this.nodes.find((n) => n.id === this.src);
          if (!srcNode || !srcNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
          } else {
            this.inFlightPackets.set(pkt.id, pkt);
            this._schedule(this.simTime, 'PACKET_FORWARD', { packet: pkt });
          }
          break;
        }

        case 'PACKET_FORWARD': {
          const pkt = p.packet;
          if (!pkt || pkt.status !== 'IN_FLIGHT') return;

          const curNode = this.nodes.find((n) => n.id === pkt.currentRouter);
          if (!curNode || !curNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }

          if (pkt.currentRouter === pkt.destination) {
            this._schedule(this.simTime, 'PACKET_DELIVER', { packet: pkt });
            return;
          }

          if (pkt.ttl <= 0) {
            this._dropPacket(pkt, 'TTL_EXPIRED');
            return;
          }

          const entry = curNode.routingTable?.[pkt.destination];
          if (!entry || entry.status !== 'ACTIVE' || !entry.nextHop) {
            this._dropPacket(pkt, 'NO_ROUTE');
            return;
          }

          const nextNode = this.nodes.find((n) => n.id === entry.nextHop);
          const edge = this.findEdge(curNode.id, entry.nextHop);
          if (!nextNode || !nextNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }
          if (!edge || !edge.up) {
            this._dropPacket(pkt, 'LINK_DOWN');
            return;
          }

          // Capacity gating over 1-second sliding window
          edge._txTimes = edge._txTimes.filter((t) => t > this.simTime - 1000);
          const avail = Math.max(0, edge.cap - edge.bg);
          if (edge._txTimes.length >= avail) {
            this._dropPacket(pkt, 'CAPACITY_EXCEEDED');
            return;
          }
          edge._txTimes.push(this.simTime);

          const delay = this.linkDelay(edge);
          pkt.ttl -= 1;
          pkt.inFlight = {
            from: curNode.id,
            to: nextNode.id,
            departAt: this.simTime,
            arriveAt: this.simTime + delay
          };

          this._schedule(this.simTime + delay, 'PACKET_ARRIVE', {
            packet: pkt,
            from: curNode.id,
            to: nextNode.id
          });
          break;
        }

        case 'PACKET_ARRIVE': {
          const pkt = p.packet;
          if (!pkt || pkt.status !== 'IN_FLIGHT') return;
          pkt.inFlight = null;

          const toNode = this.nodes.find((n) => n.id === p.to);
          const edge = this.findEdge(p.from, p.to);
          if (!toNode || !toNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }
          if (!edge || !edge.up) {
            this._dropPacket(pkt, 'LINK_DOWN');
            return;
          }

          pkt.path.push(p.to);
          pkt.currentRouter = p.to;

          if (p.to === pkt.destination) {
            this._schedule(this.simTime, 'PACKET_DELIVER', { packet: pkt });
          } else {
            this._schedule(this.simTime, 'PACKET_FORWARD', { packet: pkt });
          }
          break;
        }

        case 'PACKET_DELIVER': {
          const pkt = p.packet;
          if (!pkt || pkt.status !== 'IN_FLIGHT') return;
          pkt.status = 'DELIVERED';
          pkt.deliveredAt = this.simTime;
          pkt.delay = this.simTime - pkt.createdAt;
          pkt.inFlight = null;
          this.inFlightPackets.delete(pkt.id);

          this.stats.delivered += 1;
          this.stats.totalDelay += pkt.delay;
          const bucket = Math.floor(this.simTime / 1000);
          this.throughputBuckets.set(bucket, (this.throughputBuckets.get(bucket) || 0) + 1);
          break;
        }

        case 'FAILURE_DETECT': {
          if (p.isTriggered) this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          const res = Protocols.handleLocalChange(
            p.routerId,
            this.nodes,
            this.edges,
            (e) => this.cost(e),
            (e) => this.usable(e),
            this.protocol,
            (msg) => this._emitControlMessage(msg),
            { reason: 'failure-detect' }
          );
          this._recordProtocolResult(p.routerId, 'FAILURE_DETECT (' + p.failedTarget + ')', res);
          this._refreshRouteState();
          this._checkConvergenceComplete();
          break;
        }

        case 'LINK_RESTORE': {
          if (p.isTriggered) this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          const res = Protocols.handleLocalChange(
            p.routerId,
            this.nodes,
            this.edges,
            (e) => this.cost(e),
            (e) => this.usable(e),
            this.protocol,
            (msg) => this._emitControlMessage(msg),
            { reason: 'restore', syncTargets: p.syncTargets || [], forceSend: true }
          );
          this._recordProtocolResult(p.routerId, 'LINK_RESTORE', res);
          this._refreshRouteState();
          this._checkConvergenceComplete();
          break;
        }

        case 'ROUTING_UPDATE': {
          if (p.subtype === 'DV_PERIODIC') {
            this.periodicDvScheduled = false;
            if (this.protocol === 'distance-vector' && this.trafficActive) {
              for (const n of this.nodes) {
                if (n.up) {
                  Protocols.sendPeriodicDv(
                    n.id,
                    this.nodes,
                    this.edges,
                    (e) => this.cost(e),
                    (e) => this.usable(e),
                    (msg) => this._emitControlMessage(msg)
                  );
                }
              }
              this.periodicDvScheduled = true;
              this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
                subtype: 'DV_PERIODIC'
              });
            }
            return;
          }

          if (p.isTriggered) {
            this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          }

          if (p.subtype === 'DV_TRIGGERED_FLUSH') {
            const router = this.nodes.find((n) => n.id === p.routerId);
            if (router && router.up && router.dvState) {
              router._dvFlushPending = false;
              router._lastDvTriggeredAt = this.simTime;
              for (const nbrId of Object.keys(router.dvState.localNeighbors)) {
                const edge = this.findEdge(router.id, nbrId);
                if (!edge || !this.usable(edge)) continue;
                this._emitControlMessage({
                  type: 'DV',
                  from: router.id,
                  to: nbrId,
                  vector: Protocols.buildDvAdvertisement(router, nbrId),
                  linkCost: this.cost(edge),
                  isPeriodic: false,
                  fromCoalesceFlush: true
                });
              }
            } else if (router) {
              router._dvFlushPending = false;
            }
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'LOCAL_RECOMPUTE') {
            const res = Protocols.handleLocalChange(
              p.routerId,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              this.protocol,
              (msg) => this._emitControlMessage(msg),
              { reason: p.reason || 'recompute' }
            );
            this._recordProtocolResult(p.routerId, 'LOCAL_RECOMPUTE', res);
            this._refreshRouteState();
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'LSA') {
            const res = Protocols.receiveLsa(
              p.to,
              p.from,
              p.lsa,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              (msg) => this._emitControlMessage(msg)
            );
            if (res.accepted) {
              this._recordProtocolResult(
                p.to,
                'LSA ' + p.lsa.originId + '#' + p.lsa.seq + ' from ' + p.from,
                res
              );
              this._refreshRouteState();
            }
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'DV') {
            const res = Protocols.receiveDv(
              p.to,
              p.from,
              p.vector,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              (msg) => this._emitControlMessage(msg)
            );
            if (res.updated || res.changedEntries > 0) {
              this._recordProtocolResult(
                p.to,
                (p.isPeriodic ? 'Periodic DV' : 'Triggered DV') + ' from ' + p.from,
                res
              );
              this._refreshRouteState();
            }
            this._checkConvergenceComplete();
          }
          break;
        }
      }
    }

    _recordProtocolResult(routerId, label, res) {
      if (!res) return;
      this.stats.totalAlgoExecMs += res.execMs || 0;
      if (this.activeConvergence) {
        this.activeConvergence.totalExecMs += res.execMs || 0;
        if (res.changedEntries > 0) {
          this.activeConvergence.lastChangeTime = this.simTime;
          this.activeConvergence.anyTableChanged = true;
        }
      }
      if (res.changedEntries > 0) {
        this._logEvent(
          routerId + ' updated routing table (' + res.changedEntries + ' changed) via ' + label,
          'routing'
        );
      }
    }

    _dropPacket(pkt, reason) {
      pkt.status = 'DROPPED';
      pkt.droppedAt = this.simTime;
      pkt.dropReason = reason;
      pkt.inFlight = null;
      this.inFlightPackets.delete(pkt.id);
      this.stats.lost += 1;
      this._logEvent(pkt.id + ' dropped at ' + pkt.currentRouter + ' (' + reason + ')', 'packet');
    }

    getThroughputHistory(samples = 30) {
      const currentSec = Math.floor(this.simTime / 1000);
      const out = [];
      const startSec = Math.max(0, currentSec - samples + 1);
      for (let s = startSec; s <= currentSec; s++) {
        out.push(this.throughputBuckets.get(s) || 0);
      }
      return out;
    }

    getCurrentLinkLoad(edge) {
      const recent = edge._txTimes.filter((t) => t > this.simTime - 1000).length;
      return edge.bg + recent;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SimEngine };
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.SimEngine = SimEngine;
})(typeof window !== 'undefined' ? window : globalThis);
