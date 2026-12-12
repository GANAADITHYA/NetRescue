(function (global) {
  'use strict';

  /**
   * Compute an independent routing table for a single router using Dijkstra's
   * algorithm over currently usable links and nodes.
   *
   * @param {string} sourceId - Router ID computing its own routing table.
   * @param {Array<Object>} nodes - Topology router objects ({ id, up, ... }).
   * @param {Array<Object>} edges - Topology link objects ({ a, b, w, cap, up, bg }).
   * @param {Function} costFn - Returns positive numeric cost for an edge.
   * @param {Function} usableFn - Returns true when an edge and its endpoints are up.
   * @returns {Object<string, Object>} Map-like plain object keyed by destination ID.
   */
  function computeRouterTable(sourceId, nodes, edges, costFn, usableFn) {
    const table = {};
    const srcNode = nodes.find((n) => n.id === sourceId);

    if (!srcNode || !srcNode.up) {
      for (const n of nodes) {
        table[n.id] = {
          destination: n.id,
          nextHop: null,
          totalCost: Infinity,
          hopCount: null,
          status: 'ROUTER DOWN',
          changed: false,
          changeNote: ''
        };
      }
      return table;
    }

    const activeIds = nodes.filter((n) => n.up).map((n) => n.id);
    const dist = new Map(activeIds.map((id) => [id, Infinity]));
    const hops = new Map(activeIds.map((id) => [id, Infinity]));
    const prev = new Map();
    const unvisited = new Set(activeIds);
    const usableEdges = edges.filter(usableFn);

    dist.set(sourceId, 0);
    hops.set(sourceId, 0);

    while (unvisited.size) {
      let u = null;
      for (const candidate of unvisited) {
        if (
          u === null ||
          dist.get(candidate) < dist.get(u) ||
          (dist.get(candidate) === dist.get(u) && candidate < u)
        ) {
          u = candidate;
        }
      }
      unvisited.delete(u);

      const uDist = dist.get(u);
      if (!Number.isFinite(uDist)) break;

      for (const e of usableEdges) {
        const v = e.a === u ? e.b : e.b === u ? e.a : null;
        if (!v || !unvisited.has(v)) continue;

        const altDist = uDist + costFn(e);
        const altHops = hops.get(u) + 1;
        const curDist = dist.get(v);
        const curHops = hops.get(v);

        if (
          altDist < curDist ||
          (altDist === curDist && altHops < curHops)
        ) {
          dist.set(v, altDist);
          hops.set(v, altHops);
          prev.set(v, u);
        }
      }
    }

    for (const n of nodes) {
      if (n.id === sourceId) {
        table[n.id] = {
          destination: n.id,
          nextHop: sourceId,
          totalCost: 0,
          hopCount: 0,
          status: 'LOCAL',
          changed: false,
          changeNote: ''
        };
        continue;
      }

      const totalCost = dist.get(n.id);
      if (!n.up || !Number.isFinite(totalCost)) {
        table[n.id] = {
          destination: n.id,
          nextHop: null,
          totalCost: Infinity,
          hopCount: null,
          status: 'UNREACHABLE',
          changed: false,
          changeNote: ''
        };
        continue;
      }

      // Walk predecessors back to find the immediate next hop from sourceId.
      let hop = n.id;
      while (prev.has(hop) && prev.get(hop) !== sourceId) {
        hop = prev.get(hop);
      }

      table[n.id] = {
        destination: n.id,
        nextHop: prev.get(hop) === sourceId ? hop : null,
        totalCost,
        hopCount: hops.get(n.id),
        status: 'ACTIVE',
        changed: false,
        changeNote: ''
      };
    }

    return table;
  }

  /**
   * Compare a router's new routing table against its previous snapshot and
   * mark entries whose next hop, cost, hop count, or status changed.
   *
   * @param {Object<string, Object>|null} prevTable
   * @param {Object<string, Object>} nextTable
   * @returns {number} Count of changed entries in this router's table.
   */
  function markTableChanges(prevTable, nextTable) {
    if (!prevTable) return 0;

    // First check if any entry actually differs; if identical (e.g. periodic DV refresh),
    // preserve existing change highlights from the last real route change.
    let anyDiff = false;
    for (const [destId, entry] of Object.entries(nextTable)) {
      const prev = prevTable[destId];
      if (!prev) {
        anyDiff = true;
        break;
      }
      const costChanged =
        Math.abs((prev.totalCost ?? Infinity) - (entry.totalCost ?? Infinity)) > 1e-9 &&
        !(prev.totalCost === Infinity && entry.totalCost === Infinity);
      if (
        prev.status !== entry.status ||
        prev.nextHop !== entry.nextHop ||
        prev.hopCount !== entry.hopCount ||
        costChanged
      ) {
        anyDiff = true;
        break;
      }
    }

    if (!anyDiff) {
      for (const [destId, entry] of Object.entries(nextTable)) {
        const prev = prevTable[destId];
        if (prev) {
          entry.changed = Boolean(prev.changed);
          entry.changeNote = prev.changeNote || '';
        }
      }
      return 0;
    }

    let changedCount = 0;

    for (const [destId, entry] of Object.entries(nextTable)) {
      const prev = prevTable[destId];
      if (!prev) {
        entry.changed = true;
        entry.changeNote = 'New destination';
        changedCount++;
        continue;
      }

      const costChanged =
        Math.abs((prev.totalCost ?? Infinity) - (entry.totalCost ?? Infinity)) > 1e-9 &&
        !(prev.totalCost === Infinity && entry.totalCost === Infinity);

      if (
        prev.status !== entry.status ||
        prev.nextHop !== entry.nextHop ||
        prev.hopCount !== entry.hopCount ||
        costChanged
      ) {
        entry.changed = true;
        if (entry.status === 'UNREACHABLE' || entry.status === 'ROUTER DOWN') {
          entry.changeNote = prev.status === 'ACTIVE'
            ? `Lost route (was via ${prev.nextHop})`
            : `Status: ${prev.status} → ${entry.status}`;
        } else if (prev.status !== 'ACTIVE' && entry.status === 'ACTIVE') {
          entry.changeNote = `Route found via ${entry.nextHop}`;
        } else if (prev.nextHop !== entry.nextHop) {
          entry.changeNote = `Rerouted: ${prev.nextHop || '—'} → ${entry.nextHop || '—'}`;
        } else if (costChanged) {
          const prevStr = Number.isFinite(prev.totalCost) ? prev.totalCost.toFixed(0) : '∞';
          const nextStr = Number.isFinite(entry.totalCost) ? entry.totalCost.toFixed(0) : '∞';
          entry.changeNote = `Cost: ${prevStr} → ${nextStr} ms`;
        } else {
          entry.changeNote = 'Updated';
        }
        changedCount++;
      } else {
        entry.changed = false;
        entry.changeNote = '';
      }
    }

    return changedCount;
  }

  /**
   * Recompute independent routing tables for every router in the topology.
   *
   * @param {Array<Object>} nodes
   * @param {Array<Object>} edges
   * @param {Function} costFn
   * @param {Function} usableFn
   * @param {boolean} trackChanges - Whether to diff against previous tables.
   * @returns {number} Total number of changed entries across all routers.
   */
  function rebuildAllRoutingTables(nodes, edges, costFn, usableFn, trackChanges) {
    let totalChanged = 0;
    for (const node of nodes) {
      const prevTable = trackChanges ? node.routingTable || null : null;
      const nextTable = computeRouterTable(node.id, nodes, edges, costFn, usableFn);
      totalChanged += markTableChanges(prevTable, nextTable);
      node.routingTable = nextTable;
    }
    return totalChanged;
  }

  /**
   * Forward from srcId to dstId hop-by-hop using each current router's own
   * routing table rather than a single global path calculation.
   *
   * @param {Array<Object>} nodes
   * @param {Array<Object>} edges
   * @param {string} srcId
   * @param {string} dstId
   * @param {Function} usableFn
   * @returns {Array<string>} Ordered list of router IDs, or [] if unreachable.
   */
  function forwardUsingRoutingTables(nodes, edges, srcId, dstId, usableFn) {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const src = nodeMap.get(srcId);
    const dst = nodeMap.get(dstId);
    if (!src || !dst || !src.up || !dst.up) return [];
    if (srcId === dstId) return [srcId];

    const path = [srcId];
    const visited = new Set([srcId]);
    let currentId = srcId;

    for (let step = 0; step < nodes.length; step++) {
      const currentNode = nodeMap.get(currentId);
      const entry = currentNode?.routingTable?.[dstId];
      if (!entry || entry.status !== 'ACTIVE' || !entry.nextHop) {
        return [];
      }

      const nextId = entry.nextHop;
      if (visited.has(nextId)) {
        return [];
      }

      const nextNode = nodeMap.get(nextId);
      const link = edges.find(
        (e) =>
          ((e.a === currentId && e.b === nextId) ||
            (e.b === currentId && e.a === nextId)) &&
          usableFn(e)
      );

      if (!nextNode || !nextNode.up || !link) {
        return [];
      }

      path.push(nextId);
      visited.add(nextId);
      if (nextId === dstId) {
        return path;
      }
      currentId = nextId;
    }

    return [];
  }

  /**
   * Build a routing table indicating this router itself is down.
   *
   * @param {Array<Object>} nodes
   * @returns {Object<string, Object>}
   */
  function createDownTable(nodes) {
    const table = {};
    for (const n of nodes) {
      table[n.id] = {
        destination: n.id,
        nextHop: null,
        totalCost: Infinity,
        hopCount: null,
        status: 'ROUTER DOWN',
        changed: false,
        changeNote: ''
      };
    }
    return table;
  }

  /**
   * Clear transient change flags on a router's table without altering routes.
   *
   * @param {Object<string, Object>} table
   */
  function clearChangeFlags(table) {
    if (!table) return;
    for (const entry of Object.values(table)) {
      entry.changed = false;
      entry.changeNote = '';
    }
  }

  const api = {
    computeRouterTable,
    markTableChanges,
    rebuildAllRoutingTables,
    forwardUsingRoutingTables,
    createDownTable,
    clearChangeFlags
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.RoutingTable = api;
})(typeof window !== 'undefined' ? window : globalThis);
