import { parseIntent } from './intent.mjs';

const roleName = {pose:'姿态',composition:'构图',lighting:'光影',photo_look:'成像质感',lens:'镜头外观'};
const common = request => request.brief + '\n画幅 ' + request.aspectRatio + '，输出一张独立、无标注的照片。';
function args(prompt, assets) {
  return {prompt,transparent_background:false,...(assets.length ? {referenced_image_paths:assets.map(a=>a.path)} : {})};
}
function projectItem(asset) {
  const allowed = [];
  if (asset.roles.includes('identity')) allowed.push('保持项目指定人物的脸、发型和身形');
  if (asset.roles.includes('wardrobe')) allowed.push('保持指定服装的剪裁、面料和闭合结构');
  const {axes,...original} = asset;
  return {...original, kind:'project', primaryRole:asset.roles[0], allowed, avoid:['参考板布局与姿势'], observations:[]};
}
function photoItem(asset) {
  const observations = [], allowed = [];
  for (const {role,cues} of asset.roles) {
    const notes = [];
    for (const cue of cues) {
      if (cue.sourceSha256 !== asset.sha256 || !cue.instruction?.trim()) throw new Error('Observation differs from its original: ' + asset.assetId);
      if (notes.length === 2) break;
      if (notes.includes(cue.instruction)) continue;
      notes.push(cue.instruction);
      observations.push({role, tag:cue.tag, instruction:cue.instruction, sourceSha256:asset.sha256});
    }
    if (notes.length) allowed.push(roleName[role] + '取用：' + notes.join('；'));
  }
  if (!allowed.length) throw new Error('Assign a visible feature to each photography reference');
  return {...asset,kind:'reference',roles:asset.roles.map(row=>row.role),primaryRole:asset.roles[0].role,
    allowed, avoid:['摄影参考中的身份、服装、标识与文字'], observations};
}
export function compileReferencePack(request, project, retrieval) {
  const intent = parseIntent(request);
  const assets = [...project.assets.map(projectItem),...retrieval.selected.map(photoItem)];
  if (assets.length > 3 || new Set(assets.map(a=>a.sha256)).size !== assets.length) throw new Error('A pack holds at most three distinct originals');
  const orderedAssets = assets.map((asset,i)=>({...asset,index:i+1}));
  const sections = [common(request),...(request.constraints ?? [])];
  if (intent.lens) sections.push('本镜的拍摄意图：' + intent.lens.name + '。' + intent.lens.instruction);
  for (const a of orderedAssets) {
    sections.push('附件 ' + a.index + '（' + (a.kind === 'project' ? '项目人物／造型' : '摄影参考') + '）。' +
      a.allowed.join('。') + '。避开' + a.avoid.join('、') + '。');
  }
  const hostArgs = args(sections.join('\n'),orderedAssets);
  const lens = intent.lens && {...intent.lens, references:orderedAssets.filter(a=>a.kind==='reference' && a.roles.includes('lens'))
    .map(a=>({assetId:a.assetId,sha256:a.sha256,observations:a.observations.filter(note=>note.role==='lens')})),
    uncovered:retrieval.uncoveredTargets?.lens ?? intent.lens.tags};
  return {orderedAssets,prompt:hostArgs.prompt,hostArgs,characterLock:project.lock ?? null,
    uncovered:retrieval.uncovered,...(lens ? {lens} : {})};
}
