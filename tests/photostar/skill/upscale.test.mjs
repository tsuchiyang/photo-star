import assert from 'node:assert/strict';
import test from 'node:test';
import {createCanvas} from '@napi-rs/canvas';
import {portraitGraph,localComfy} from '../../../lib/photostar/skill/upscale-comfy.mjs';
import {portraitRegion,raster,retainSourceDetail,sourceRegion,textureLayer} from '../../../lib/photostar/skill/upscale-texture.mjs';

function solid(w,h,fill) {
  const c=createCanvas(w,h),ctx=c.getContext('2d');
  ctx.fillStyle=fill;ctx.fillRect(0,0,w,h);
  return c;
}
const pixels=c=>c.getContext('2d').getImageData(0,0,c.width,c.height).data;
const catalog={adapters:{pores:{role:'skin',trigger:'natural skin',weight:.5},strands:{role:'hair',trigger:'detailed hair',weight:.5}}};

test('each masked region has independent LoRA-on and same-noise off branches, including CLIP',()=>{
  const region={role:'skin',positive:'pores',negative:'wax',box:[10,10,84,80],work:[80,80],weight:.52,denoise:.21,steps:12};
  const g=portraitGraph({image:'input.png',names:{upscaler:'2x',checkpoint:'xl',skin:'pores',hair:'strands'},
    regions:[region,{...region,role:'hair'}],seed:19,prefix:'test'});
  assert.equal(Object.keys(g.outputs).length,5);
  const node=(id)=>g.graph[Array.isArray(id)?id[0]:id];
  const sampler=key=>node(node(node(g.outputs[key]).inputs.images).inputs.samples).inputs;
  for(const role of ['skin','hair']){
    const off=sampler(role+'-control'),on=sampler(role+'-on');
    assert.deepEqual(off.latent_image,on.latent_image);
    for(const field of ['steps','seed','cfg','denoise','scheduler','sampler_name'])assert.equal(off[field],on[field]);
    assert.equal(node(on.model).class_type,'LoraLoader');
    assert.deepEqual(node(on.model).inputs.model,off.model);
    assert.equal(node(on.positive).inputs.text,node(off.positive).inputs.text);
    assert.deepEqual(node(on.positive).inputs.clip,[on.model[0],1]);
  }
  assert.notDeepEqual(sampler('skin-on').model,sampler('hair-on').model);
  const justBase=portraitGraph({image:'input.png',names:{upscaler:'2x'},regions:[],seed:19,prefix:'base'});
  assert.deepEqual(Object.keys(justBase.outputs),['base']);
  assert.ok(Object.values(justBase.graph).every(n=>n.class_type!=='CheckpointLoaderSimple'));
});

test('masks must belong to the right image and adapter role, with observable grayscale coverage',()=>{
  const source={width:64,height:72},m=solid(64,72,'black');
  const args=()=>portraitRegion(m,source,'skin',{adapter:'pores'},catalog);
  assert.throws(args,/empty/);
  const ctx=m.getContext('2d');ctx.fillStyle='red';ctx.fillRect(15,22,10,10);assert.throws(args,/grayscale/);
  ctx.fillStyle='white';ctx.fillRect(15,22,10,10);
  assert.throws(()=>portraitRegion(m,{width:60,height:72},'skin',{adapter:'pores'},catalog),/match/);
  assert.throws(()=>portraitRegion(m,source,'skin',{adapter:'strands'},catalog),/Incompatible/);
  assert.equal(args().work[0]%8,0);
  assert.throws(()=>localComfy('https://example.com'),/local/);
});

test('an identical pair or a constant exposure shift produces a transparent texture layer and unchanged pixels',async()=>{
  const base=solid(64,64,'#778165'),mask=solid(32,32,'#888888');
  const a=solid(64,64,'#666666');
  for(const b of [a,solid(64,64,'#888888')]){
    const comp=await raster(base.toBuffer('image/png'));
    const r=textureLayer(base,comp,mask,a,b,{box:[0,0,64,64],work:[64,64],mix:1,role:'skin'});
    assert.deepEqual(pixels(base),pixels(comp));
    assert.equal(r.metrics.changedPixels,0);
    const rgba=pixels(await raster(r.png));assert.ok(!rgba.some((v,i)=>i%4===3&&v));
  }
});

test('a texture signal changes only the selected pixels and the exported transparent patch reproduces them',async()=>{
  const base=solid(64,64,'#70675B'),mask=solid(32,32,'black');
  const m=mask.getContext('2d');m.fillStyle='white';m.fillRect(9,9,15,15);
  const a=solid(64,64,'#646464'),b=solid(64,64,'#646464');
  const t=b.getContext('2d');t.fillStyle='white';for(let x=0;x<64;x+=3)t.fillRect(x,0,1,64);
  const comp=await raster(base.toBuffer('image/png'));
  const result=textureLayer(base,comp,mask,a,b,{box:[0,0,64,64],work:[64,64],mix:.7,role:'hair'});
  assert.ok(result.metrics.changedPixels>100 && result.metrics.maxChannelDelta<=16);
  const p=pixels(comp),orig=pixels(base);
  for(let y=0;y<64;y++)for(let x=0;x<64;x++)if(x<16||x>50||y<16||y>50){
    const i=4*(y*64+x);assert.deepEqual(p.slice(i,i+4),orig.slice(i,i+4));
  }
  const rebuilt=await raster(base.toBuffer('image/png'));rebuilt.getContext('2d').drawImage(await raster(result.png),0,0);
  assert.deepEqual(pixels(comp),pixels(rebuilt));
});

test('an area reserved for the original texture can suppress LoRA independently of the rest of the face',async()=>{
  const source=solid(32,32,'#777'),base=solid(64,64,'#777');
  const reserved=solid(32,32,'black'),face=solid(32,32,'white');
  const brush=reserved.getContext('2d');
  brush.fillStyle='white';
  brush.fillRect(10,10,10,10);
  const original=source.getContext('2d');
  original.fillStyle='#aaa';
  for(let x=0;x<32;x+=4)original.fillRect(x,0,1,32);
  const spec=sourceRegion(reserved,source,.83);
  assert.throws(()=>sourceRegion(reserved,source,0),/mix/);
  const composite=await raster(base.toBuffer('image/png'));
  const retained=retainSourceDetail(base,composite,reserved,source,spec);
  assert.ok(retained.metrics.changedPixels>0 && retained.metrics.maxChannelDelta<=24);
  const off=solid(64,64,'#666'),on=solid(64,64,'#666');
  const marks=on.getContext('2d');
  marks.fillStyle='#999';
  for(let x=0;x<64;x+=3)marks.fillRect(x,0,1,64);
  const adapted=textureLayer(base,composite,face,off,on,{box:[0,0,64,64],work:[64,64],mix:.8,role:'skin'},reserved);
  const retainedPixels=pixels(await raster(retained.png)),adaptedPixels=pixels(await raster(adapted.png));
  assert.ok(adapted.metrics.changedPixels>0);
  for(let i=3;i<retainedPixels.length;i+=4)if(retainedPixels[i])assert.equal(adaptedPixels[i],0);
  const recreated=await raster(base.toBuffer('image/png'));
  for(const item of [retained,adapted])recreated.getContext('2d').drawImage(await raster(item.png),0,0);
  assert.deepEqual(pixels(recreated),pixels(composite));
});
