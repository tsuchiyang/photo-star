import assert from 'node:assert/strict';
import test from 'node:test';
import {GlobalFonts,createCanvas} from '@napi-rs/canvas';
import {readPsd} from 'ag-psd';
import {sha256} from '../../../lib/photostar/skill/sources.mjs';
import {composeEditorial} from '../../../lib/photostar/skill/magazine-layout.mjs';

const width=170,height=100, base=createCanvas(width,height);
const ctx=base.getContext('2d');
ctx.fillStyle='#204060';ctx.fillRect(0,0,width,height);
const source=base.toBuffer('image/png');
const family=['Arial','DejaVu Sans','Liberation Sans'].find(name=>GlobalFonts.has(name)) ?? GlobalFonts.families[0].family;
const plan={version:1,sourceSha256:sha256(source),subjectOutline:[[35,0],[64,0],[64,99],[35,99]],layers:[
  {name:'Headline',type:'text',contents:'TEST',family,postScriptName:'FixtureFace',size:45,x:8,y:65,color:'#ffffff',behindSubject:true},
  {name:'Ink',type:'halftone',rect:[0,75,66,18],pitch:7,radius:2,color:'#00ff22',blendMode:'screen',opacity:0.6}]};
test('a saved PSD has live type, a separate mask, an editable blending layer, the unaltered base and a composite',async()=>{
  const res=await composeEditorial(source,plan,'.');
  assert(res.layers[0].covered>0 && res.layers[0].visible>0);
  const doc=readPsd(res.psd,{useImageData:true});
  assert.equal(doc.children[1].text.text,'TEST');
  assert.equal(doc.children[2].blendMode,'screen');assert.equal(doc.children[2].text,undefined);
  const cut=doc.children[1].mask.imageData.data;
  assert.equal(cut[(50*width+45)*4],0); assert.equal(cut[(50*width+15)*4],255);
  assert.deepEqual([...doc.children[0].imageData.data.slice(0,4)],[32,64,96,255]);
  assert.equal(doc.width,width);assert.equal(doc.height,height);
});
test('changed source, an empty occlusion and a mislabeled effect are rejected',async()=>{
  await assert.rejects(composeEditorial(source,{...plan,sourceSha256:'0'.repeat(64)},'.'),/original/);
  await assert.rejects(composeEditorial(source,{...plan,subjectOutline:[[0,0],[1,0],[1,1]]},'.'),/hide some ink/);
  await assert.rejects(composeEditorial(source,{...plan,layers:[{...plan.layers[1],type:'flatten'}]},'.'),/Unknown/);
});
