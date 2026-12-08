module comb_case(input [1:0] sel, input [3:0] a,b,c, output logic [3:0] y);
  always_comb begin
    case (sel)
      2'b00: y = a;
      2'b01, 2'b10: y = b;
      default: y = c;
    endcase
  end
endmodule
