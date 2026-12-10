module split_bit_fanout(
  input [3:0] a, b,
  output y0, y1, y2
);
  assign y0 = ((a[0] & b[0]) | b[1]) ^ b[2];
  assign y1 = a[0] | b[2];
  assign y2 = a[2] ^ b[0];
endmodule
