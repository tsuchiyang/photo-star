import { canSendOriginal } from './request.mjs';

export const photoRoles = ['pose', 'composition', 'lighting', 'photo_look', 'lens'];
const weight = {
  portrait:0.2,fashion:0.2,editorial:0.35,motion:0.4,street:0.5,day:0.4,night:0.6,
  studio:0.6,interior:0.5,exterior:0.5,hand_contact:0.65,
  seated:3,standing:2,walking:3,leaning:2.5,reaching:2.5,direct_gaze:2,downward_gaze:2,
  high_saturation:3,black_white:3,muted:2.5,full_body:2,half_body:2,close_up:2,
  window_frame:2,negative_space:2,cast_shadow:2,direct_flash:2.5,window_light:2,backlight:2,
  bowed_edges:5,straight_wide_edges:5,narrow_view:4,near_far_scale:4,layered_distance:4,
};
const importance = tag => weight[tag] ?? 1.5;
const incompatible = {
  pose:[['seated','standing','walking']], composition:[['close_up','half_body','full_body']],
  lens:[['bowed_edges','straight_wide_edges'],['near_far_scale','layered_distance']],
  lighting:[['hard_light','soft_light']], photo_look:[['high_saturation','muted','black_white','sepia']],
};
function conflictsWithBrief(role,wanted,observed) {
  return (incompatible[role] ?? []).some(group => {
    const requested=group.filter(tag=>wanted.includes(tag));
    return requested.length && group.some(tag=>observed.has(tag)) && !requested.some(tag=>observed.has(tag));
  });
}

function sourceRoles(intent, source) {
  const roles = [];
  for (const role of photoRoles) {
    const wanted = intent.axes[role] ?? [];
    const observations = (source.axes[role] ?? []).filter(cue=>cue.origin!=='source_keyword');
    if (!wanted.length || observations.some(cue => intent.avoid?.[role]?.includes(cue.tag)) ||
        conflictsWithBrief(role,wanted,new Set(observations.map(c=>c.tag)))) continue;
    const person = ['person','group'].includes(source.subject);
    const handStudy = source.subject==='hands' && [...(intent.axes.pose??[]),...(intent.axes.composition??[])].includes('hand_detail');
    if (!person && !handStudy && (role === 'pose' || (role === 'composition' && wanted.some(tag =>
      ['portrait','close_up','half_body','full_body','environmental_portrait'].includes(tag))))) continue;
    const specificHandAction=wanted.some(tag=>['pressing','adjusting_cuff','holding','collar_contact'].includes(tag));
    const cues = observations.filter(cue => wanted.includes(cue.tag) && !(cue.tag==='hand_contact' && specificHandAction))
      .map(cue => ({...cue,origin:cue.origin ?? 'original_inspection',sourceSha256:source.sha256}))
      .sort((a,b)=>importance(b.tag)-importance(a.tag));
    const fields = [];
    if (!cues.length) continue;
    const matched=[...new Set(cues.map(c=>c.tag))].reduce((sum,tag)=>sum+importance(tag),0);
    const score=matched;
    roles.push({role,cues,fields,score,coverage:Math.min(1,score/wanted.reduce((sum,tag)=>sum+importance(tag),0))});
  }
  return roles;
}

function assign(photos, lensTag) {
  const selected = new Map();
  let covered = 0, score = 0;
  let primaryLens = false;
  for (const role of photoRoles) {
    let owner, best;
    for (const photo of photos) {
      const match = photo.roles.find(item => item.role === role);
      if (!match) continue;
      const primary = role==='lens' && match.cues.some(c=>c.tag===lensTag);
      if (role==='lens' && primaryLens && !primary) continue;
      if (!best || (primary && !primaryLens) || match.score > best.score) {
        owner = photo; best = match;
        if (role==='lens') primaryLens=primary;
      }
    }
    if (!owner) continue;
    if (!selected.has(owner.assetId)) selected.set(owner.assetId, {...owner,roles:[]});
    selected.get(owner.assetId).roles.push(best);
    covered++;
    score += best.score;
  }
  return {covered,primaryLens,score:score-Math.max(0,selected.size-1)*0.4,selected:[...selected.values()]};
}

export function selectMinimalPack(intent, sources, maxPhotos) {
  if (!Number.isInteger(maxPhotos) || maxPhotos < 0 || maxPhotos > 3) throw new TypeError('Expected a photo reference budget of 0–3');
  const candidates = sources.map(source => ({...source,eligible:canSendOriginal(source,source.grant),
    roles:sourceRoles(intent,source)})).sort((a,b) => a.sourceId.localeCompare(b.sourceId));
  const eligible = candidates.filter(row => row.eligible && row.roles.length);
  const lensTag=intent.lens?.tags[0];
  let best = assign([],lensTag);
  function consider(pack, start) {
    const choice = assign(pack,lensTag);
    const tied = Math.abs(choice.score-best.score) < 1e-8;
    const better = choice.score > best.score + 1e-8 || (tied && (choice.covered>best.covered ||
      (choice.covered===best.covered && choice.selected.length<best.selected.length)));
    if (choice.primaryLens !== best.primaryLens ? choice.primaryLens : better) best = choice;
    if (pack.length >= maxPhotos) return;
    for (let i = start; i < eligible.length; i++) {
      const next = eligible[i];
      if (pack.some(p => p.sha256 === next.sha256 || (p.duplicateCluster && p.duplicateCluster === next.duplicateCluster))) continue;
      consider([...pack,next],i+1);
    }
  }
  consider([],0);
  const covered = new Set(best.selected.flatMap(row => row.roles.map(item => item.role)));
  const uncoveredTargets = Object.fromEntries(photoRoles.filter(role => role !== 'lens' || intent.axes.lens).map(role => {
    const observed = new Set(best.selected.flatMap(photo => photo.roles.filter(r=>r.role===role).flatMap(r=>r.cues.map(c=>c.tag))));
    return [role,(intent.axes[role] ?? []).filter(tag => !observed.has(tag))];
  }));
  return {candidates:candidates.map(({assetId,sourceId,sha256,eligible,roles}) => ({assetId,sourceId,sha256,eligible,roles})),
    selected:best.selected.map(({axes,...row}) => row),
    uncovered:photoRoles.filter(role => intent.axes[role]?.length && !covered.has(role)),uncoveredTargets};
}

export async function retrieveReferences(intent, sources, maxPhotos, {exclude=[]}={}) {
  const eligible = sources.filter(row => !exclude.includes(row.assetId));
  const pack = selectMinimalPack(intent, eligible, maxPhotos);
  return {library:'local', queries:intent.queries, ...pack};
}
