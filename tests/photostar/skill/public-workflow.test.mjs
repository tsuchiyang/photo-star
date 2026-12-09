import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDemo } from '../../../examples/offline-demo.mjs';
import { syntheticPng } from '../../../examples/synthetic-image.mjs';
import { prepareSkillRun, dispatchPrepared, collectPrepared, reviewPrepared, prepareRetry, dispatchRetry } from '#photo-star-skill';

async function workspace(t) {
  const root=await mkdtemp(join(tmpdir(),'photo-star-public-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

test('CLI starts from an unrelated cwd and completes local reference selection, a labelled synthetic receipt, review, sheet and reopened PSD',async t=>{
  const root=await workspace(t),sample=await runDemo(root);
  assert.equal(sample.execution,'synthetic'); assert.equal(sample.referenceCount,1);
  const read=rel=>readFile(join(sample.directory,rel));
  assert.equal((await read(sample.layeredPsd)).toString('ascii',0,4),'8BPS');
  assert.deepEqual([...(await read(sample.contactSheet)).subarray(0,2)],[255,216]);
  assert.equal(JSON.parse(await read('runs/paper-study/selected.json')).selectionBasis,'fixture_check');
  assert.deepEqual(await read(sample.selected),syntheticPng());
});

test('a revoked caller reference blocks dispatch, an empty context supports a text shoot and a series reserves separate shots',async t=>{
  const root=await workspace(t),contextFile=join(root,'context.json');
  const row={id:'gray',path:'r.png',allowRendererInput:true,observations:{lighting:[{tag:'soft_light',instruction:'A continuous light-to-dark ramp.'}]}};
  await writeFile(join(root,'r.png'),syntheticPng(32,40,1));
  await writeFile(contextFile,JSON.stringify({assets:[row]}));
  const options={requestId:'granted',request:{brief:'A soft light still life.',requireReference:true},contextFile,outputsRoot:root};
  const job=await prepareSkillRun(options);
  await writeFile(contextFile,JSON.stringify({assets:[{...row,observations:{lighting:[{tag:'soft_light',instruction:'Revised observation.'}]}}]}));
  await assert.rejects(dispatchPrepared(job.runDir),/observation changed/);
  await writeFile(contextFile,JSON.stringify({assets:[{...row,allowRendererInput:false}]}));
  await assert.rejects(dispatchPrepared(job.runDir),/permission/);
  await assert.rejects(prepareSkillRun(options),/different brief, context or method/);
  const blocked = await prepareSkillRun({...options,requestId:'without-grant'});
  assert.equal(blocked.status,'no_eligible_photo_reference');
  const series=await prepareSkillRun({requestId:'series',request:{brief:'A series of shapes.',outputCount:2},outputsRoot:root});
  assert.equal(series.shots.length,2);assert.notEqual(series.shots[0].runDir,series.shots[1].runDir);
  const permit=await dispatchPrepared(series.shots[1].runDir);
  assert.equal(permit.args.referenced_image_paths,undefined);
});

test('a failed external render can be retried once, and a later synthetic observation cannot overwrite it',async t=>{
  const root=await workspace(t);
  const request={brief:'A balanced still life.',renderer:'external'};
  const {runDir}=await prepareSkillRun({requestId:'retry',request,outputsRoot:root});
  const first=await dispatchPrepared(runDir);
  const failure=await collectPrepared(runDir,{attemptId:first.attemptId,submittedArgs:first.args,error:'Test host unavailable'});
  assert.equal(failure.result.status,'failed');assert.equal(failure.receipt.execution,'external_host');
  assert.equal((await prepareRetry(runDir)).action,'retry_same_args');
  const second=await dispatchRetry(runDir);
  const nativePath=join(root,'image.png');await writeFile(nativePath,syntheticPng());
  const secondReturn=await collectPrepared(runDir,{attemptId:second.attemptId,submittedArgs:second.args,execution:'synthetic',nativePath});
  assert.equal(secondReturn.result.render.receipts.length,2);
  await assert.rejects(collectPrepared(runDir,{attemptId:first.attemptId,submittedArgs:first.args,execution:'synthetic',nativePath}),/different outcome/);
  await assert.rejects(dispatchRetry(runDir),/budget/);
});

test('a review can replace the blamed lighting original without selecting a duplicate of its bytes',async t=>{
  const root=await workspace(t),contextFile=join(root,'context.json');
  await Promise.all([writeFile(join(root,'one.png'),syntheticPng(32,40,1)),writeFile(join(root,'two.png'),syntheticPng(32,40,2))]);
  const assets=[['a','one.png'],['a-copy','one.png'],['b','two.png']].map(([id,path])=>({
    id,path,allowRendererInput:true,observations:{lighting:[{tag:'soft_light',instruction:'Use a gradual shadow transition.'}]},
  }));
  await writeFile(contextFile,JSON.stringify({assets}));
  const job=await prepareSkillRun({requestId:'replacement',request:{brief:'A soft light still life.',maxReferences:1},contextFile,outputsRoot:root});
  const first=await dispatchPrepared(job.runDir);assert.equal(first.orderedAssets[0].assetId,'a');
  const nativePath=join(root,'generated.png');await writeFile(nativePath,syntheticPng());
  const result=await collectPrepared(job.runDir,{attemptId:first.attemptId,submittedArgs:first.args,nativePath,execution:'synthetic'});
  const omitted={state:'not_applicable',note:'Shape study with no model or garments.'};
  const review=await reviewPrepared(job.runDir,{candidateSha256:result.receipt.media.sha256,reviewer:{kind:'fixture',name:'shape check'},axes:{
    identity:omitted,wardrobe:omitted,pose:omitted,composition:{state:'pass',note:'Rectangle visible.'},
    lighting:{state:'major',note:'Replace the pronounced bright edge.',referenceId:'a'},
    photo_look:{state:'pass',note:'Palette as requested.'},artifact:{state:'pass',note:'Raster valid.'},
  }});
  assert.equal(review.nextAction,'replace_reference');
  const plan=await prepareRetry(job.runDir);
  assert.deepEqual([...plan.excluded].sort(),['a','a-copy']);
  const second=await dispatchRetry(job.runDir);
  assert.equal(second.orderedAssets[0].assetId,'b');assert.equal(second.ordinal,2);
});

test('identity and wardrobe can share one caller original while the photographic roles use a different image',async t=>{
  const root=await workspace(t),contextFile=join(root,'context.json');
  await Promise.all([writeFile(join(root,'a.png'),syntheticPng(24,30,1)),writeFile(join(root,'b.png'),syntheticPng(24,30,2))]);
  const note={lighting:[{tag:'soft_light',instruction:'Keep the transition soft.'}]};
  await writeFile(contextFile,JSON.stringify({assets:[
    {id:'form',path:'a.png',allowRendererInput:true,characterId:'shape',wardrobeLookId:'color',observations:note},
    {id:'gradient',path:'b.png',allowRendererInput:true,observations:note},
  ]}));
  const job=await prepareSkillRun({requestId:'roles',request:{brief:'A soft light composition.',characterId:'shape',wardrobeLookId:'color'},contextFile,outputsRoot:root});
  const {orderedAssets}=await dispatchPrepared(job.runDir);
  assert.deepEqual(orderedAssets.map(a=>[a.assetId,a.roles]),[['form',['identity','wardrobe']],['gradient',['lighting']]]);
});
