// Kept in sync with examples/compare_demo_timing.txt by sample_examples.test.js.
export const sampleTiming = String.raw`# Independently composed demonstration values, not measured STA results.
# Companion input: two_equivalent_style_modules.v
@stage post_map
@unit ns
@module compare_demo
point at rt slack delay slew edge
u_join/A1 0.10 0.20 0.10 0.00 0.02 r
u_join/A2 0.10 0.20 0.10 0.00 0.02 r
u_join/A3 0.10 0.20 0.10 0.00 0.02 r
u_join/ZN 0.25 0.21 -0.04 0.15 0.03 r
joined 0.25 0.21 -0.04 0.00 0.03 r
u_parity/A 0.25 0.21 -0.04 0.00 0.03 r
u_parity/B 0.15 0.25 0.10 0.00 0.02 r
u_parity/Z 0.40 0.36 -0.04 0.15 0.04 r
y 0.40 0.36 -0.04 0.00 0.04 r
@module compare_demo_Flex
point at rt slack delay slew edge
u_product/A1 0.10 0.20 0.10 0.00 0.02 r
u_product/A2 0.10 0.20 0.10 0.00 0.02 r
u_product/A3 0.10 0.20 0.10 0.00 0.02 r
u_product/ZN 0.15 0.25 0.10 0.05 0.02 r
u_invert/A 0.15 0.25 0.10 0.00 0.02 r
u_invert/ZN 0.20 0.25 0.05 0.05 0.02 r
u_mix/A 0.20 0.25 0.05 0.00 0.02 r
u_mix/B 0.15 0.25 0.10 0.00 0.02 r
u_mix/Z 0.30 0.315 0.015 0.10 0.03 r
result 0.30 0.315 0.015 0.00 0.03 r
y 0.30 0.315 0.015 0.00 0.03 r
`;
