import test from 'node:test';
import assert from 'node:assert/strict';
import {experimentWorkProfile,experimentQualityCapacity,experimentPhaseTimeout} from '../../tools/research/aig_fast_layout/work_profiles.mjs';
test('quality diagnostics have explicit bounded capacities, preserve defaults, and reject unknown identities',()=>{
  assert.deepEqual(experimentWorkProfile(),{});
  assert.equal(experimentQualityCapacity().maxCandidateChecks,20000000);
  assert.equal(experimentPhaseTimeout('bounded'),20000);
  assert.equal(experimentPhaseTimeout('quality'),180000);
  const options=experimentWorkProfile('quality');options.maxWork=1;
  assert.equal(experimentWorkProfile('quality').maxWork,2000000000);
  for(const fn of [experimentWorkProfile,experimentQualityCapacity,experimentPhaseTimeout])assert.throws(()=>fn('unbounded'),/Unknown AIG experiment work profile/);
});
