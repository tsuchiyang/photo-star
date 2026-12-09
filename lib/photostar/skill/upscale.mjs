import {mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {dirname,join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {selectedExposure} from './finishing.mjs';
import {readDocument,sha256} from './sources.mjs';
import {portraitGraph,localComfy} from './upscale-comfy.mjs';
import {raster,portraitRegion,sourceRegion,retainSourceDetail,textureLayer} from './upscale-texture.mjs';

const json=value=>JSON.stringify(value,null,2)+'\n';
const safeLeaf=name=>typeof name==='string' && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(name);
const digest=/^[0-9a-f]{64}$/;
const exists=error=>['EEXIST','EPERM','ENOTEMPTY'].includes(error.code);

export async function upscalePrepared(runDir,{recipeFile,outputDir,serverUrl}={}) {
  if(typeof recipeFile!=='string'||!recipeFile.trim())throw new Error('Provide an upscale recipeFile');
  const {selection}=await selectedExposure(runDir);
  const [src,recipe]=await Promise.all([readFile(selection.path),readDocument(recipeFile)]);
  const catalog=recipe.models;
  if (!catalog || typeof catalog !== 'object' || !catalog.upscaler) throw new Error('The recipe must supply its own models.upscaler');
  if (catalog.adapters !== undefined && (!catalog.adapters || typeof catalog.adapters !== 'object' || Array.isArray(catalog.adapters))) throw new Error('models.adapters must map IDs to local adapter definitions');
  const sourceSha256=sha256(src);
  if(sourceSha256!==selection.candidateSha256 || recipe.version!==1 || recipe.sourceSha256!==sourceSha256) {
    throw new Error('The upscale recipe must refer to the selected original');
  }
  const seed=recipe.seed??27182;
  if(!Number.isSafeInteger(seed)||seed<0)throw new Error('Invalid sampling seed');
  if(!recipe.regions || typeof recipe.regions!=='object' || Array.isArray(recipe.regions) ||
      Object.keys(recipe.regions).some(key=>!['skin','hair'].includes(key)))throw new Error('Use skin and/or hair masks, or empty regions for 2x only');
  const source=await raster(src),regions=[],masks={};
  const required=[['upscaler','upscale_models',catalog.upscaler]];
  async function readMask(role,input) {
    if(!input || typeof input.mask!=='string' || !input.mask || !digest.test(input.maskSha256))throw new Error('Provide the '+role+' mask path and SHA-256');
    const bytes=await readFile(resolve(dirname(resolve(recipeFile)),input.mask));
    if(sha256(bytes)!==input.maskSha256)throw new Error(role+' mask digest changed');
    return raster(bytes);
  }
  for(const role of ['skin','hair']) {
    if(!Object.hasOwn(recipe.regions,role))continue;
    const input=recipe.regions[role];
    masks[role]=await readMask(role,input);
    const spec=portraitRegion(masks[role],source,role,input,catalog);
    regions.push({...spec,maskSha256:input.maskSha256});
    required.push([role,'loras',catalog.adapters[spec.adapter]]);
  }
  if(regions.length)required.push(['checkpoint','checkpoints',catalog.checkpoint]);
  const weights = {};
  for (const [key,,item] of required) {
    if (!item || typeof item.name !== 'string' || item.name.split('/').some(part => !/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/.test(part)) || !digest.test(item.sha256)) {
      throw new Error('Provide a model path relative to its local ComfyUI model folder and a SHA-256 for ' + key);
    }
    weights[key] = {name:item.name,sha256:item.sha256};
  }
  const dims=[source.width*2,source.height*2];
  const plan={version:1,sourceSha256,sourceSize:[source.width,source.height],size:dims,seed,weights,regions};
  if(recipe.retainSource!==undefined){
    masks.source=await readMask('source',recipe.retainSource);
    plan.retainSource={...sourceRegion(masks.source,source,recipe.retainSource.mix),maskSha256:recipe.retainSource.maskSha256};
  }
  const layerSpecs=plan.retainSource?[plan.retainSource,...regions]:regions;
  const key=sha256(Buffer.from(json(plan)));
  const dest=join(resolve(outputDir??runDir),'upscale-2x');
  async function published() {
    let receipt;
    try {receipt=await readDocument(join(dest,'receipt.json'));}catch(e){if(e.code==='ENOENT')return null;throw e;}
    if(receipt.key!==key || Object.keys(plan).some(field=>!isDeepStrictEqual(receipt[field],plan[field])))throw new Error('This directory already holds another upscale recipe');
    const photo=layerSpecs.length?'portrait.png':'base.png';
    const expected=new Set(['base.png','workflow.json',photo,...layerSpecs.map(spec=>spec.role+'-layer.png')]);
    if(receipt.photograph!==photo || !receipt.files || !isDeepStrictEqual(new Set(Object.keys(receipt.files)),expected) ||
        !Array.isArray(receipt.layers) || receipt.layers.length!==layerSpecs.length || receipt.layers.some((layer,i)=>
          layer.role!==layerSpecs[i].role || layer.file!==layer.role+'-layer.png' || !isDeepStrictEqual(layer.box,layerSpecs[i].box))) {
      throw new Error('Incomplete published upscale receipt');
    }
    for(const [name,hash] of Object.entries(receipt.files)) {
      if(!safeLeaf(name)||!digest.test(hash)||sha256(await readFile(join(dest,name)))!==hash)throw new Error('Published upscale file differs: '+name);
    }
    return {...receipt,directory:dest};
  }
  const prior=await published();if(prior)return prior;
  const client=localComfy(serverUrl);
  const names=await client.models(required);
  const incoming=await client.upload(src,sourceSha256);
  await mkdir(dirname(dest),{recursive:true});
  // Reserve a single host dispatch for this destination across retries and concurrent local callers.
  const pending=dest+'.pending';
  const stage=await mkdtemp(join(dirname(dest),'.upscale-request-'));
  const id=randomUUID();
  const built=portraitGraph({image:incoming,names,regions,seed,prefix:'photostar-sr/'+id});
  const ticket={id,key,server:client.origin,graph:built.graph,outputs:built.outputs};
  let owner=false;
  try {
    await writeFile(join(stage,'job.json'),json(ticket));
    try {await rename(stage,pending);owner=true;}catch(e){if(!exists(e))throw e;}
  } finally {await rm(stage,{recursive:true,force:true});}
  let job=ticket;
  if(!owner) {
    try {job=await readDocument(join(pending,'job.json'));}
    catch(e) {
      if(e.code!=='ENOENT')throw e;
      const completed=await published();
      if(completed)return completed;
      throw e;
    }
  }
  if(job.key!==key || job.server!==client.origin)throw new Error('An earlier upscale job here belongs to a different recipe or server');
  if(owner) {
    // A previous caller can finish while this caller hashes the local weights.
    let completed;
    try {completed=await published();}
    catch(e) {await rm(pending,{recursive:true,force:true});throw e;}
    if(completed) {await rm(pending,{recursive:true,force:true});return completed;}
    try {await client.submit(job.graph,job.id);}
    catch(e){
      if(e.status>=400 && e.status<500)await rm(pending,{recursive:true,force:true});
      throw e;
    }
  }
  const history=await client.wait(job.id);
  const draft=await mkdtemp(join(dirname(dest),'.upscale-publish-'));
  try {
    const baseBytes=await client.pixels(history,job.outputs.base),base=await raster(baseBytes);
    if(base.width!==dims[0]||base.height!==dims[1])throw new Error('The native model did not return exactly 2x');
    const files={};
    async function save(name,bytes){await writeFile(join(draft,name),bytes);files[name]=sha256(bytes);}
    await save('base.png',baseBytes);
    await save('workflow.json',Buffer.from(json(job.graph)));
    const composite=await raster(baseBytes),layers=[];
    if(plan.retainSource){
      const result=retainSourceDetail(base,composite,masks.source,source,plan.retainSource);
      await save('source-layer.png',result.png);
      layers.push({role:'source',file:'source-layer.png',box:plan.retainSource.box,...result.metrics});
    }
    for(const spec of regions) {
      const role=spec.role;
      const [off,on]=await Promise.all(['control','on'].map(label=>client.pixels(history,job.outputs[role+'-'+label])));
      const [neutral,refined]=await Promise.all([raster(off),raster(on)]);
      const result=textureLayer(base,composite,masks[role],neutral,refined,spec,masks.source);
      const file=role+'-layer.png';
      await save(file,result.png);
      const pixels=canvas=>sha256(canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data);
      layers.push({role,file,box:spec.box,controlPixelSha256:pixels(neutral),adapterPixelSha256:pixels(refined),...result.metrics});
    }
    const photograph=layerSpecs.length?'portrait.png':'base.png';
    if(layerSpecs.length)await save(photograph,composite.toBuffer('image/png'));
    const receipt={...plan,key,backend:'local-comfyui',promptId:job.id,photograph,files,layers};
    await writeFile(join(draft,'receipt.json'),json(receipt));
    try{await rename(draft,dest);}catch(e){if(!exists(e))throw e;const done=await published();if(!done)throw e;return done;}
    return {...receipt,directory:dest};
  } finally {
    await rm(draft,{recursive:true,force:true});
    // Keep the ticket on a failed run so a retry can collect the original job.
    if(await published())await rm(pending,{recursive:true,force:true});
  }
}
