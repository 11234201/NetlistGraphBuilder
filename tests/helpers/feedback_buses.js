// Each bank feeds its Q bus back into D through the XOR. A shared clock
// creates wire segments with many overlapping lists of logical edge IDs.
export function feedbackBuses(banks, width, prefix = "") {
  const range = `[${width - 1}:0]`;
  const lines = [`module feedback(input clk, input ${range} a, output ${range} y);`];
  for (let bank = 0; bank < banks; bank++) {
    const q = "feedback_bus_q_" + bank, d = "data_bus_d_" + bank;
    lines.push(`wire ${range} ${q}, ${d};`);
    for (let bit = 0; bit < width; bit++) {
      lines.push(`DFF_X1 ${prefix}state_reg_${bank}_${bit}(.D(${d}[${bit}]),.CK(clk),.Q(${q}[${bit}]));`);
    }
    lines.push(`assign ${d} = ${q} ^ ${bank ? "feedback_bus_q_" + (bank - 1) : "a"};`);
  }
  lines.push(`assign y = feedback_bus_q_${banks - 1}; endmodule`);
  return lines.join("\n");
}
