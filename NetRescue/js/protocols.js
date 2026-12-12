(function (global) {
  'use strict';

  const RT = global.NetRescue?.RoutingTable || require('./routing-table.js');
  const MAX_HOPS = 15;

  function getUsableIncidentLinks(routerId, nodes, edges, costFn, usableFn) {
    const links = {};
    for (const e of edges) {
      if (!usableFn(e)) continue;
      if (e.a === routerId) {
        links[e.b] = costFn(e);
      } else if (e.b === routerId) {
        links[e.a] = costFn(e);
      }
    }
    return links;
  }

  function cloneLsa(lsa) {
    return {
      originId: lsa.originId,
      seq: lsa.seq,
      up: lsa.up,
      links: { ...lsa.links }
    };
  }

  function cloneVector(vec) {
    const out = {};
    for (const [k, v] of Object.entries(vec || {})) {
      out[k] = { cost: v.cost, hops: v.hops };
    }
    return out;
  }

  /**
   * Run Dijkstra's SPF locally on a single router's LSDB (not global edges).
   */
  function runLocalDijkstra(router, nodes) {
    const t0 = performance.now();
    if (!router.up) {
      const downTable = RT.createDownTable(nodes);
      return { table: downTable, execMs: performance.now() - t0 };
    }

    const lsdb = router.lsState?.lsdb || {};
    const nodeIds = nodes.map((n) => n.id);
    const activeIds = nodeIds.filter((id) => lsdb[id] && lsdb[id].up !== false);

    const dist = new Map(activeIds.map((id) => [id, Infinity]));
    const hops = new Map(activeIds.map((id) => [id, Infinity]));
    const prev = new Map();
    const unvisited = new Set(activeIds);

    if (dist.has(router.id)) {
      dist.set(router.id, 0);
      hops.set(router.id, 0);
    }

    while (unvisited.size) {
      let u = null;
      for (const cand of unvisited) {
        if (
          u === null ||
          dist.get(cand) < dist.get(u) ||
          (dist.get(cand) === dist.get(u) && cand < u)
        ) {
          u = cand;
        }
      }
      unvisited.delete(u);

      const uDist = dist.get(u);
      if (!Number.isFinite(uDist)) break;

      const lsaU = lsdb[u];
      if (!lsaU || lsaU.up === false) continue;

      for (const [v, linkCost] of Object.entries(lsaU.links || {})) {
        if (!unvisited.has(v)) continue;
        // Bidirectional adjacency check (both routers' LSAs report the link)
        const lsaV = lsdb[v];
        if (!lsaV || lsaV.up === false || lsaV.links?.[u] === undefined) continue;

        const altDist = uDist + linkCost;
        const altHops = hops.get(u) + 1;
        const curDist = dist.get(v);
        const curHops = hops.get(v);

        if (altDist < curDist || (altDist === curDist && altHops < curHops)) {
          dist.set(v, altDist);
          hops.set(v, altHops);
          prev.set(v, u);
        }
      }
    }

    const table = {};
    for (const n of nodes) {
      if (n.id === router.id) {
        table[n.id] = {
          destination: n.id,
          nextHop: router.id,
          totalCost: 0,
          hopCount: 0,
          status: 'LOCAL',
          changed: false,
          changeNote: ''
        };
        continue;
      }

      const totalCost = dist.get(n.id);
      if (!Number.isFinite(totalCost)) {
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

      let hop = n.id;
      while (prev.has(hop) && prev.get(hop) !== router.id) {
        hop = prev.get(hop);
      }

      table[n.id] = {
        destination: n.id,
        nextHop: prev.get(hop) === router.id ? hop : null,
        totalCost,
        hopCount: hops.get(n.id),
        status: 'ACTIVE',
        changed: false,
        changeNote: ''
      };
    }

    return { table, execMs: performance.now() - t0 };
  }

  /**
   * Run distributed Bellman-Ford relaxation locally on a single router
   * using only its localNeighbors and last received neighborVectors.
   */
  function runLocalBellmanFord(router, nodes) {
    const t0 = performance.now();
    if (!router.up) {
      return {
        dv: {},
        table: RT.createDownTable(nodes),
        execMs: performance.now() - t0
      };
    }

    const dvState = router.dvState;
    const newDv = {};
    const table = {};

    for (const dest of nodes) {
      if (dest.id === router.id) {
        newDv[dest.id] = { cost: 0, nextHop: router.id, hops: 0 };
        table[dest.id] = {
          destination: dest.id,
          nextHop: router.id,
          totalCost: 0,
          hopCount: 0,
          status: 'LOCAL',
          changed: false,
          changeNote: ''
        };
        continue;
      }

      let bestCost = Infinity;
      let bestHop = null;
      let bestHops = null;

      for (const [nbrId, linkCost] of Object.entries(dvState.localNeighbors)) {
        let candCost = Infinity;
        let candHops = Infinity;

        if (nbrId === dest.id) {
          candCost = linkCost;
          candHops = 1;
        } else {
          const nbrVec = dvState.neighborVectors[nbrId];
          const entry = nbrVec?.[dest.id];
          if (entry && Number.isFinite(entry.cost) && entry.hops !== null) {
            candHops = 1 + entry.hops;
            if (candHops <= MAX_HOPS) {
              candCost = linkCost + entry.cost;
            }
          }
        }

        if (!Number.isFinite(candCost)) continue;

        if (
          candCost < bestCost ||
          (candCost === bestCost &&
            (candHops < bestHops ||
              (candHops === bestHops && (bestHop === null || nbrId < bestHop))))
        ) {
          bestCost = candCost;
          bestHop = nbrId;
          bestHops = candHops;
        }
      }

      if (Number.isFinite(bestCost)) {
        newDv[dest.id] = { cost: bestCost, nextHop: bestHop, hops: bestHops };
        table[dest.id] = {
          destination: dest.id,
          nextHop: bestHop,
          totalCost: bestCost,
          hopCount: bestHops,
          status: 'ACTIVE',
          changed: false,
          changeNote: ''
        };
      } else {
        newDv[dest.id] = { cost: Infinity, nextHop: null, hops: null };
        table[dest.id] = {
          destination: dest.id,
          nextHop: null,
          totalCost: Infinity,
          hopCount: null,
          status: 'UNREACHABLE',
          changed: false,
          changeNote: ''
        };
      }
    }

    return { dv: newDv, table, execMs: performance.now() - t0 };
  }

  function dvEquals(a, b) {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
      const va = a?.[k];
      const vb = b?.[k];
      if (!va || !vb) return false;
      const ca = va.cost;
      const cb = vb.cost;
      const sameCost =
        (ca === Infinity && cb === Infinity) ||
        (Number.isFinite(ca) && Number.isFinite(cb) && Math.abs(ca - cb) < 1e-9);
      if (!sameCost || va.nextHop !== vb.nextHop || va.hops !== vb.hops) {
        return false;
      }
    }
    return true;
  }

  /**
   * Build a neighbor-specific distance vector using Split Horizon with Poison Reverse.
   */
  function buildDvAdvertisement(router, neighborId) {
    const vec = {};
    for (const [destId, entry] of Object.entries(router.dvState?.dv || {})) {
      if (entry.nextHop === neighborId && destId !== neighborId) {
        vec[destId] = { cost: Infinity, hops: null };
      } else {
        vec[destId] = { cost: entry.cost, hops: entry.hops };
      }
    }
    return vec;
  }

  /**
   * Initialize steady-state protocol databases and routing tables for all routers.
   * For Link State, seeds LSDBs and runs per-router Dijkstra.
   * For Distance Vector, runs synchronous neighbor-to-neighbor Bellman-Ford rounds.
   */
  function initializeProtocolState(nodes, edges, costFn, usableFn, protocol, trackChanges = false) {
    let totalExecMs = 0;
    let totalChanged = 0;
    const prevTables = new Map(nodes.map((n) => [n.id, trackChanges ? n.routingTable : null]));

    // Always reset protocol structures cleanly
    const initialLsas = {};
    for (const n of nodes) {
      const links = n.up ? getUsableIncidentLinks(n.id, nodes, edges, costFn, usableFn) : {};
      const nextSeq = (n.lsState?.lsaSeq || 0) + 1;
      n.lsState = {
        lsaSeq: nextSeq,
        knownLocalLinks: links,
        lsdb: {}
      };
      initialLsas[n.id] = {
        originId: n.id,
        seq: nextSeq,
        up: n.up,
        links: { ...links }
      };

      n.dvState = {
        localNeighbors: { ...links },
        neighborVectors: {},
        dv: {}
      };
      for (const d of nodes) {
        n.dvState.dv[d.id] =
          n.up && d.id === n.id
            ? { cost: 0, nextHop: n.id, hops: 0 }
            : { cost: Infinity, nextHop: null, hops: null };
      }
    }

    if (protocol === 'link-state') {
      for (const n of nodes) {
        for (const [originId, lsa] of Object.entries(initialLsas)) {
          n.lsState.lsdb[originId] = cloneLsa(lsa);
        }
        const { table, execMs } = runLocalDijkstra(n, nodes);
        totalExecMs += execMs;
        totalChanged += RT.markTableChanges(prevTables.get(n.id), table);
        n.routingTable = table;
      }
    } else {
      // Distributed Bellman-Ford convergence rounds over direct neighbors only
      let rounds = 0;
      let anyChanged = true;
      while (anyChanged && rounds <= MAX_HOPS + 2) {
        anyChanged = false;
        rounds++;
        // Snapshot neighbor ads for this round
        const outAds = new Map();
        for (const n of nodes) {
          if (!n.up) continue;
          const perNbr = {};
          for (const nbrId of Object.keys(n.dvState.localNeighbors)) {
            perNbr[nbrId] = buildDvAdvertisement(n, nbrId);
          }
          outAds.set(n.id, perNbr);
        }
        // Deliver neighbor ads and relax locally
        for (const n of nodes) {
          if (!n.up) continue;
          for (const nbrId of Object.keys(n.dvState.localNeighbors)) {
            const ad = outAds.get(nbrId)?.[n.id];
            if (ad) n.dvState.neighborVectors[nbrId] = ad;
          }
          const { dv, table, execMs } = runLocalBellmanFord(n, nodes);
          totalExecMs += execMs;
          if (!dvEquals(n.dvState.dv, dv)) {
            anyChanged = true;
          }
          n.dvState.dv = dv;
          n.routingTable = table;
        }
      }
      for (const n of nodes) {
        if (!n.up) n.routingTable = RT.createDownTable(nodes);
        totalChanged += RT.markTableChanges(prevTables.get(n.id), n.routingTable);
      }
    }

    return { execMs: totalExecMs, changedEntries: totalChanged };
  }

  /**
   * Handle a local link/neighbor change detected at `routerId`.
   * Emits LSAs (Link State) or triggered DV updates (Distance Vector) to active neighbors.
   */
  function handleLocalChange(routerId, nodes, edges, costFn, usableFn, protocol, emitControlMsg, options = {}) {
    const router = nodes.find((n) => n.id === routerId);
    if (!router) return { execMs: 0, changedEntries: 0 };

    const prevTable = router.routingTable || null;

    if (!router.up) {
      const downTable = RT.createDownTable(nodes);
      const changedEntries = RT.markTableChanges(prevTable, downTable);
      router.routingTable = downTable;
      return { execMs: 0, changedEntries };
    }

    const activeLinks = getUsableIncidentLinks(routerId, nodes, edges, costFn, usableFn);

    if (protocol === 'link-state') {
      router.lsState = router.lsState || { lsaSeq: 0, knownLocalLinks: {}, lsdb: {} };
      router.lsState.knownLocalLinks = activeLinks;
      router.lsState.lsaSeq += 1;
      const lsa = {
        originId: router.id,
        seq: router.lsState.lsaSeq,
        up: true,
        links: { ...activeLinks }
      };
      router.lsState.lsdb[router.id] = cloneLsa(lsa);

      const { table, execMs } = runLocalDijkstra(router, nodes);
      const changedEntries = RT.markTableChanges(prevTable, table);
      router.routingTable = table;

      // Flood new LSA to all active neighbors
      for (const [nbrId, linkCost] of Object.entries(activeLinks)) {
        emitControlMsg({
          type: 'LSA',
          from: router.id,
          to: nbrId,
          lsa: cloneLsa(lsa),
          linkCost,
          reason: options.reason || 'local-change'
        });
      }

      // On link/router restoration, also sync existing LSDB entries to the restored neighbor(s)
      if (options.syncTargets && options.syncTargets.length) {
        for (const nbrId of options.syncTargets) {
          if (activeLinks[nbrId] === undefined) continue;
          for (const storedLsa of Object.values(router.lsState.lsdb)) {
            if (storedLsa.originId === router.id) continue;
            emitControlMsg({
              type: 'LSA',
              from: router.id,
              to: nbrId,
              lsa: cloneLsa(storedLsa),
              linkCost: activeLinks[nbrId],
              reason: 'lsdb-sync'
            });
          }
        }
      }

      return { execMs, changedEntries };
    }

    // Distance Vector
    router.dvState = router.dvState || { localNeighbors: {}, neighborVectors: {}, dv: {} };
    router.dvState.localNeighbors = { ...activeLinks };
    for (const knownNbr of Object.keys(router.dvState.neighborVectors)) {
      if (activeLinks[knownNbr] === undefined) {
        delete router.dvState.neighborVectors[knownNbr];
      }
    }

    const oldDv = router.dvState.dv;
    const { dv, table, execMs } = runLocalBellmanFord(router, nodes);
    const changedEntries = RT.markTableChanges(prevTable, table);
    const vecChanged = !dvEquals(oldDv, dv);
    router.dvState.dv = dv;
    router.routingTable = table;

    if (vecChanged || options.forceSend) {
      for (const [nbrId, linkCost] of Object.entries(activeLinks)) {
        emitControlMsg({
          type: 'DV',
          from: router.id,
          to: nbrId,
          vector: buildDvAdvertisement(router, nbrId),
          linkCost,
          isPeriodic: false
        });
      }
    }

    return { execMs, changedEntries };
  }

  /**
   * Process an arriving LSA at `routerId`.
   */
  function receiveLsa(routerId, fromId, lsa, nodes, edges, costFn, usableFn, emitControlMsg) {
    const router = nodes.find((n) => n.id === routerId);
    if (!router || !router.up) {
      return { accepted: false, execMs: 0, changedEntries: 0 };
    }

    const activeLinks = getUsableIncidentLinks(routerId, nodes, edges, costFn, usableFn);
    if (activeLinks[fromId] === undefined) {
      return { accepted: false, execMs: 0, changedEntries: 0 };
    }

    router.lsState = router.lsState || { lsaSeq: 0, knownLocalLinks: activeLinks, lsdb: {} };
    const existing = router.lsState.lsdb[lsa.originId];
    if (existing && existing.seq >= lsa.seq) {
      return { accepted: false, execMs: 0, changedEntries: 0 };
    }

    router.lsState.lsdb[lsa.originId] = cloneLsa(lsa);
    const prevTable = router.routingTable || null;
    const { table, execMs } = runLocalDijkstra(router, nodes);
    const changedEntries = RT.markTableChanges(prevTable, table);
    router.routingTable = table;

    // Flood to all active neighbors except the one we received it from
    for (const [nbrId, linkCost] of Object.entries(activeLinks)) {
      if (nbrId === fromId) continue;
      emitControlMsg({
        type: 'LSA',
        from: router.id,
        to: nbrId,
        lsa: cloneLsa(lsa),
        linkCost,
        reason: 'flood'
      });
    }

    return { accepted: true, execMs, changedEntries };
  }

  /**
   * Process an arriving Distance Vector advertisement at `routerId`.
   */
  function receiveDv(routerId, fromId, vector, nodes, edges, costFn, usableFn, emitControlMsg) {
    const router = nodes.find((n) => n.id === routerId);
    if (!router || !router.up || !router.dvState) {
      return { updated: false, execMs: 0, changedEntries: 0 };
    }

    const activeLinks = getUsableIncidentLinks(routerId, nodes, edges, costFn, usableFn);
    if (activeLinks[fromId] === undefined) {
      return { updated: false, execMs: 0, changedEntries: 0 };
    }

    router.dvState.localNeighbors = { ...activeLinks };
    router.dvState.neighborVectors[fromId] = cloneVector(vector);

    const oldDv = router.dvState.dv;
    const prevTable = router.routingTable || null;
    const { dv, table, execMs } = runLocalBellmanFord(router, nodes);
    const changedEntries = RT.markTableChanges(prevTable, table);
    const vecChanged = !dvEquals(oldDv, dv);

    router.dvState.dv = dv;
    router.routingTable = table;

    if (vecChanged) {
      for (const [nbrId, linkCost] of Object.entries(activeLinks)) {
        emitControlMsg({
          type: 'DV',
          from: router.id,
          to: nbrId,
          vector: buildDvAdvertisement(router, nbrId),
          linkCost,
          isPeriodic: false
        });
      }
    }

    return { updated: vecChanged, execMs, changedEntries };
  }

  /**
   * Emit periodic Distance Vector updates from `routerId` to its active neighbors.
   */
  function sendPeriodicDv(routerId, nodes, edges, costFn, usableFn, emitControlMsg) {
    const router = nodes.find((n) => n.id === routerId);
    if (!router || !router.up || !router.dvState) return 0;

    const activeLinks = getUsableIncidentLinks(routerId, nodes, edges, costFn, usableFn);
    router.dvState.localNeighbors = { ...activeLinks };

    let sent = 0;
    for (const [nbrId, linkCost] of Object.entries(activeLinks)) {
      emitControlMsg({
        type: 'DV',
        from: router.id,
        to: nbrId,
        vector: buildDvAdvertisement(router, nbrId),
        linkCost,
        isPeriodic: true
      });
      sent++;
    }
    return sent;
  }

  const api = {
    MAX_HOPS,
    initializeProtocolState,
    handleLocalChange,
    receiveLsa,
    receiveDv,
    sendPeriodicDv,
    buildDvAdvertisement,
    runLocalDijkstra,
    runLocalBellmanFord
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.Protocols = api;
})(typeof window !== 'undefined' ? window : globalThis);
