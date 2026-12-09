import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeRequest} from '../../../lib/photostar/skill/request.mjs';
import {parseIntent} from '../../../lib/photostar/skill/intent.mjs';
import {compileReferencePack} from '../../../lib/photostar/skill/compiler.mjs';
import {selectMinimalPack} from '../../../lib/photostar/skill/retrieval.mjs';

const intent = brief => parseIntent(normalizeRequest({brief}));
test('projection, distance and viewing height remain independent and respect negative or ambiguous requests',()=>{
  assert.equal(intent('广角全景').lens.family,'wide');
  assert.equal(intent('低机位直线型超广角').lens.family,'ultra_wide');
  assert.equal(intent('想拍微距细节').lens.family,'macro');
  assert.equal(intent('标准镜头').lens.family,'standard');
  assert.equal(intent('不要鱼眼，改用长焦').lens.family,'telephoto');
  assert.equal(intent('鱼眼或长焦').lens,undefined);
  assert.equal(intent('35mm 胶片的纹理').lens,undefined);
  const lens=intent('用135mm镜头，固定机位平视').lens;
  assert.equal(lens.family,'telephoto'); assert.equal(lens.focalLengthMm,135); assert.equal(lens.distance,'fixed');
  assert.equal(lens.height,'eye'); assert(!lens.tags.includes('layered_distance'));
  assert.equal(intent('全幅鱼眼贴近模特，低机位').lens.distance,'near');
  for (const lens of [{family:'zoomish'}, {family:'wide',height:'waist-ish'}, {family:'wide',distance:['far']},
    {family:'wide',focalLengthMm:-2},{family:'macro',focus:''}]) assert.throws(()=>normalizeRequest({brief:'portrait',lens}));
});

function evidence(id, lensCues, extra = {}) {
  const sha256 = id.repeat(64), rightsRecordId='grant-'+id;
  return {sourceId:id,assetId:id,sha256,rightsRecordId,path:'fixture-'+id+'.jpg',subject:'person',
    axes:{lens:lensCues,...extra},grant:{assetId:id,sha256,rightsRecordId,allowRendererInput:true}};
}
test('a visually observed projection wins an attachment slot; folder hints never become lens evidence',()=>{
  const request=normalizeRequest({brief:'时尚，半身，直闪，人物看向镜头',lens:{family:'fisheye',distance:'near',height:'low',nearAnchor:'左手',farAnchor:'门框'}});
  const wanted=parseIntent(request);
  const cue = (tag, instruction) => ({tag,instruction,origin:'original_inspection'});
  const source=evidence('a',[cue('bowed_edges','画缘的砖缝鼓成弧线。')]);
  const generic=evidence('b',[cue('near_far_scale','手掌放大。')],{
    lighting:[cue('direct_flash','可见近轴短影。')],composition:[cue('half_body','裁切到腰。')],pose:[cue('direct_gaze','视线投向镜头。')]});
  const folder=evidence('c',[{tag:'bowed_edges',instruction:'fisheye directory',origin:'source_keyword'}]);
  const selected=selectMinimalPack(wanted,[generic,source,folder],1);
  const pack=compileReferencePack(request,{assets:[]},selected);
  assert.deepEqual(pack.hostArgs.referenced_image_paths,[source.path]);
  assert.equal(pack.lens.references[0].sha256,source.sha256);
  assert.deepEqual(pack.lens.uncovered,['near_far_scale']);
  assert.match(pack.hostArgs.prompt,/左手/); assert.match(pack.hostArgs.prompt,/门框/); assert.match(pack.hostArgs.prompt,/砖缝鼓成弧线/);
  assert(wanted.queries.some(query=>query.camera?.cameraHeight==='low'));
  const noProof=compileReferencePack(request,{assets:[]},selectMinimalPack(wanted,[folder],1));
  assert.deepEqual(noProof.lens.references,[]); assert.deepEqual(noProof.lens.uncovered,['bowed_edges','near_far_scale']);
});
