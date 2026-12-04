export const BUS_ADAPTER_RAIL_INSET = 7;
const TAP_PITCH = 17;
const JOIN_PITCH = 10;
const JOIN_WIDTH = 24;
const MINIMUM_SPLIT_WIDTH = 32;
const MAXIMUM_SPLIT_WIDTH = 102;

export function prepareBusAdapterGeometry(node) {
  if (!node.busAdapter) return null;
  const { taps } = node.busAdapter;
  const split = node.gateKind === "split";
  const labelWidth = split ? taps.reduce((maximum, tap) => Math.max(maximum, (tap.rangeLabel?.length || 0) * 5.5), 0) : 0;
  const width = split ? Math.max(MINIMUM_SPLIT_WIDTH,
    Math.min(MAXIMUM_SPLIT_WIDTH, labelWidth + BUS_ADAPTER_RAIL_INSET + 9)) : JOIN_WIDTH;
  const pitch = split ? TAP_PITCH : JOIN_PITCH;
  return { size: { width, height: pitch * (taps.length + 1) }, cellPinPitch: pitch };
}
