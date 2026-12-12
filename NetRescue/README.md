# NetRescue — Self-Healing Network Simulator

## Run on Windows 11
Extract the ZIP, then double-click index.html in Edge or Chrome. No installation, server, internet, or dependencies required. For editing, open the folder in VS Code.

## Demo
1. Start transmission with R1 to R6. The initial shortest route is R1–R2–R3–R6 (30 ms).
2. Select Link R2–R3 and toggle failure. The engine recomputes a route; the lower path costs 45 ms.
3. Fail R1 to demonstrate a disconnected network and packet loss. Restore all to recover.
4. Select congestion-aware policy, then toggle background congestion on R2–R3. The routing cost rises from 10 to 42 ms, so the alternative route is preferred.
5. Try a higher packet rate than link capacity to demonstrate simulated drops. Export the report.
6. Use the topology editor to add a router and connect it with links.

## Architecture and algorithm
HTML/CSS dashboard, vanilla JavaScript graph model, SVG visualization, Dijkstra routing, aggregate packet simulator, event logger and JSON export. The graph is undirected; each link has latency, capacity, background load and availability. Failed nodes and links are excluded. Dijkstra selects the minimum sum of positive link costs; adaptive cost is latency × (1 + 4 × background load / capacity). The implementation scans unvisited vertices, taking O(V² + VE) time with its simple edge scans.

Each one-second simulation tick generates the configured number of packets. Delivered packets are limited by the smallest residual capacity along the path; remaining packets are dropped. No route means all packets are dropped. Mean latency is a modeled estimate using latency × (1 + background load / capacity). Throughput is delivered packets per tick. Recovery measures local recomputation duration for immediate reroutes or elapsed disconnection time until restoration. The animation is illustrative, not individual packet tracking.

## Limitations
Educational simulation, not real network monitoring or a full OSPF implementation. Failure detection is an immediate simulated event, not heartbeat polling. No actual sockets, queues, protocol messages or measured real network latency. State is in memory; export before closing. Topology positions are automatically assigned and may overlap in large custom networks.

## Expected checks (manual)
- Initial route 30 ms; failure of R2–R3 gives 45 ms alternate route.
- Failed source yields no route and 100% loss for subsequent ticks.
- Restoring source resumes delivery.
- At 20 packets/s on capacity-10 links with no background load, 10 packets/s delivered.
- Congestion-aware policy avoids the loaded primary link.
- Export contains topology, events and statistics.
