// 64 MiB at 256 bytes per expanded edge. Measured retained heap was
// 12.56 MiB for 65,536 edges and 45.66 MiB for 262,144 (short names).
// This limits multiplicative expansion, not ordinary fanout or process RSS.
export const MAX_MULTI_DRIVER_EDGES = 262144;
export const MULTI_DRIVER_LIMIT_CODE = "netlist.multi-driver-edge-limit";

function measure(netDrivers, netLoads) {
  // Match the emitter's exact (node, pin) comparison, including repeated
  // terminals and distinct pins on a single instance.
  const counts = new Map();
  let majority;
  for (const driver of netDrivers) {
    let pins = counts.get(driver.nodeId);
    if (!pins) {
      pins = new Map();
      counts.set(driver.nodeId, pins);
    }
    const count = (pins.get(driver.pin) || 0) + 1;
    pins.set(driver.pin, count);
    if (count * 2 > netDrivers.length) majority = driver;
  }
  let edgeCount = 0;
  for (const load of netLoads) edgeCount += netDrivers.length - (counts.get(load.nodeId)?.get(load.pin) || 0);
  return { edgeCount, majority };
}

// Only nets that reached a second driver are visited. Compute the complete
// demand before materialization so a permutation cannot change the failure.
export function planMultiDriverEdges(moduleName, nets, drivers, loads, compactRequests) {
  const plans = new Map();
  let requestedEdges = 0, largest;
  for (const net of nets) {
    const netLoads = loads.get(net);
    if (!netLoads || compactRequests.get(net)?.handled) continue;
    const netDrivers = drivers.get(net);
    const { edgeCount, majority } = measure(netDrivers, netLoads);
    requestedEdges += edgeCount;
    const demand = { net, driverCount: netDrivers.length, loadCount: netLoads.length, edgeCount };
    if (!largest || largest.edgeCount < edgeCount || (largest.edgeCount === edgeCount && net < largest.net)) largest = demand;
    plans.set(net, { demand, majority });
  }
  if (requestedEdges > MAX_MULTI_DRIVER_EDGES) {
    const message = `Multi-driver nets need ${requestedEdges} edges (limit ${MAX_MULTI_DRIVER_EDGES}). ` +
      `Check pin directions on ${String(largest.net).slice(0, 100)} or open a smaller module.`;
    throw Object.assign(new RangeError(message), {
      code: MULTI_DRIVER_LIMIT_CODE,
      diagnostic: { moduleName, requestedEdges, maximumEdges: MAX_MULTI_DRIVER_EDGES, netCount: plans.size, ...largest }
    });
  }
  return plans;
}
