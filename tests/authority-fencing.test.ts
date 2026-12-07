import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FakeFence,requireFence} from '../packages/server/src/authority/fencing.js';
test('partitioned owner prevents replacement; complete terminal fence covers SFU and TURN',async()=>{
  const binding={project:'p',session:'s',generation:'g',launch:'launch-1',placements:['host-1'],relays:['turn-1']};
  const adapter=new FakeFence();
  await assert.rejects(requireFence(adapter,binding,'fresh'),/fence_required/);
  assert.equal(adapter.canStart(binding.launch),true);
  adapter.partitioned=false;
  await requireFence(adapter,binding,'new-nonce');
  assert.equal(adapter.canStart(binding.launch),false);
  for (const bad of [{nonce:'old'},{restartDenied:false},{covered:['host-1']}]) {
    const good=await adapter.retire(binding,'fresh');
    await assert.rejects(requireFence({retire:async()=>({...good!,...bad})},binding,'fresh'));
  }
});
