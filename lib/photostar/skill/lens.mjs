// These are requested optical appearances. A visual match does not establish the original lens or EXIF.
const optics = {
  fisheye: {
    name: '鱼眼', tags: ['bowed_edges'], match: /鱼眼|\bfish[- ]?eye\b/i,
    instruction: '保留很宽的视场，让偏离画心的环境直边产生可指认的弧线。依拍摄要求决定取满画幅还是保留圆形成像。',
  },
  ultra_wide: {
    name: '直线型超广角', tags: ['straight_wide_edges'], match: /超广角|超广镜头|\bultra[- ]?wide\b/i,
    instruction: '纳入近物和两侧环境，边缘形体可以拉长，原本笔直的建筑边仍呈直线。',
  },
  wide: {
    name: '广角', tags: ['wide_environment'], match: /(?<!超)广角|\bwide[- ]angle\b/i,
    instruction: '同框交代主体及其两侧的空间，把近物与远处的环境联系起来。',
  },
  standard: {
    name: '标准镜头', tags: ['moderate_view'], match: /标准镜头|标头|\b(?:normal|standard) lens\b/i,
    instruction: '采用适中的视场；取景范围随站位决定，保留人物和周遭结构的相对尺度。',
  },
  telephoto: {
    name: '长焦', tags: ['narrow_view'], match: /长焦|望远镜头|\btelephoto\b|\blong lens\b/i,
    instruction: '采用较窄的视场。若以相同人物占幅远距重拍，近处与远处物体的相对大小更接近，背景层次显得贴近。',
  },
  macro: {
    name: '微距', tags: ['magnified_detail'], match: /微距|\bmacro(?:graphy)?\b/i,
    instruction: '把小范围的实物纹理放大到主画面，选定一处合焦面，让前后纹理的清晰度过渡可见。',
  },
};
const distances = {near:'近距离拍摄，最近部位相对远处主体显著放大', medium:'保持普通交谈距离', far:'退远取景，以前后物体的大小关系表现远站位', fixed:'机位固定，在原站位改变视场，保留各层原有的遮挡关系和相对比例'};
const heights = {low:'机位低于主体腰部', eye:'机位与眼睛等高', high:'机位在主体眼睛上方'};
const clipped = input => typeof input === 'string' && input.trim() && input.trim().length <= 180;

export function normalizeLens(input) {
  if (!input || typeof input.family!=='string' || !Object.hasOwn(optics, input.family)) throw new TypeError('Invalid lens family');
  const result = {family:input.family};
  if (input.focalLengthMm !== undefined) {
    if (!Number.isFinite(input.focalLengthMm) || input.focalLengthMm<=0) throw new TypeError('Invalid intended focal length');
    result.focalLengthMm=input.focalLengthMm;
  }
  for (const [name, choices] of [['distance', distances], ['height', heights]]) {
    if (input[name] === undefined) continue;
    if (typeof input[name]!=='string' || !Object.hasOwn(choices, input[name])) throw new TypeError('Invalid lens ' + name);
    result[name] = input[name];
  }
  for (const key of ['nearAnchor','farAnchor','focus']) {
    if (input[key] === undefined) continue;
    if (!clipped(input[key])) throw new TypeError('Invalid lens ' + key);
    result[key] = input[key].trim();
  }
  return result;
}

export function lensFromClauses(clauses) {
  const families = new Set();
  const focalLengths = new Set();
  for (const clause of clauses) {
    const hits = Object.keys(optics).filter(key => optics[key].match.test(clause));
    for (const key of hits) {
      if (key==='wide' && (hits.includes('fisheye') || hits.includes('ultra_wide'))) continue;
      if (key==='ultra_wide' && hits.includes('fisheye')) continue;
      families.add(key);
    }
    if (/\d\s*[-–~至到]\s*\d/.test(clause)) continue;
    for (const match of clause.matchAll(/(\d+(?:\.\d+)?)\s*(?:mm|毫米)(?!\s*(?:胶片|底片|负片|胶卷|film|stock))/gi)) {
      if (+match[1]>0) focalLengths.add(+match[1]);
    }
  }
  if (families.size>1 || focalLengths.size>1) return undefined;
  const [focalLengthMm]=focalLengths;
  const [named]=families;
  if (!named && !focalLengthMm) return undefined;
  const family=named ?? (focalLengthMm<24 ? 'ultra_wide' : focalLengthMm<40 ? 'wide' : focalLengthMm<70 ? 'standard' : 'telephoto');
  const text=clauses.join(' ');
  const distance=pickCue(text,{
    fixed:/固定机位|机位不动|\bfixed (?:camera|position)\b/i,
    near:/贴近(?:镜头|人物|模特|主体)|镜头贴近|近距离拍|\b(?:at close range|camera up close)\b/i,
    far:/拉远机位|退远|远距离拍|\b(?:from a distance|step back)\b/i});
  const height=pickCue(text,{low:/低机位|低于腰|腰部以下|\blow angle\b/i, eye:/平视|眼睛等高|\beye[- ]level\b/i,
    high:/高机位|从上方俯拍|\bhigh angle\b/i});
  return {family,...(focalLengthMm ? {focalLengthMm} : {}),...(distance ? {distance} : {}),...(height ? {height} : {})};
}

function pickCue(text,choices) {
  const matches=Object.keys(choices).filter(key=>choices[key].test(text));
  return matches.length===1 ? matches[0] : undefined;
}

export function lensIntent(choice) {
  if (!choice) return undefined;
  const spec = optics[choice.family];
  const tags = [...spec.tags];
  if (choice.distance === 'near') tags.push('near_far_scale');
  if (choice.distance === 'far') tags.push('layered_distance');
  const projection=choice.family==='telephoto' && choice.distance==='fixed' ? '从指定站位收窄视场' : spec.instruction;
  const instructions = [choice.focalLengthMm && '目标等效焦距 '+choice.focalLengthMm+' mm',projection, distances[choice.distance], heights[choice.height],
    choice.nearAnchor && '近景锚点为' + choice.nearAnchor, choice.farAnchor && '远景锚点为' + choice.farAnchor,
    choice.focus && '焦点落在' + choice.focus].filter(Boolean);
  return {...choice, name:spec.name, tags, instruction:instructions.join('。').replace(/。+/g,'。').replace(/。$/,'')+'。'};
}
