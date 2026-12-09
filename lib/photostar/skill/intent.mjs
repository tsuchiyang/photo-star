import {lensFromClauses, lensIntent} from './lens.mjs';

// A cue names something to look for in a photograph. Only some cues have an equivalent,
// comparable measured field. A standing pose, for example, does not specify joint coordinates.
const vocabulary = {
  pose: [
    ['standing', /站(?:着|立|姿|在)|\bstand(?:ing)?\b/i],
    ['seated', /坐(?:着|姿|在|下)|落座|\b(?:seated|sitting|sit)\b/i],
    ['walking', /行走|走(?:路|动|在|进|出|过|下|上|向)|迈(?:步|出|下|上|开)|跨(?:步|过)|\b(?:walk(?:ing|s)?|mid[- ]stride|stepp?(?:ing)? (?:down|up|out|through))\b/i],
    ['motion', /动作中|运动中|奔跑|跑过|\bin motion\b/i],
    ['leaning', /倚|斜靠|靠(?:着|在|住|墙|窗|玻璃|栏杆)|\blean(?:ing)?\b/i],
    ['profile', /侧脸|面部侧面|头(?:部)?转(?:成|向)侧面|\b(?:face in profile|profile portrait|facial profile)\b/i, 'pose.headOrientation.yawClass', 'profile'],
    ['side_view', /侧身|身体侧面|\b(?:body in profile|side[- ]on body)\b/i, 'pose.bodyOrientation.yawClass', 'profile'],
    ['side_view', /侧面(?:拍|取景|视角|全身)|从侧面(?:拍|取景|观察)|\b(?:side view|shot from the side)\b/i],
    ['back_view', /背影|背对镜头|\b(?:back view|facing away from (?:the )?camera)\b/i, 'pose.bodyOrientation.yawClass', 'back'],
    ['front_view', /正脸|脸(?:部)?正对镜头|\b(?:frontal face|front[- ]facing face)\b/i, 'pose.headOrientation.yawClass', 'front'],
    ['front_view', /正面站(?:立|着)|身体(?:正对|朝向)镜头|\b(?:body facing (?:the )?camera|frontal body)\b/i, 'pose.bodyOrientation.yawClass', 'front'],
    ['three_quarter', /四分之三侧(?:脸|面)|\bthree[- ]quarter (?:face|view)\b/i],
    ['head_turn', /回头|转(?:过)?头|扭头|头(?:部)?(?:微微|略微|轻轻|稍稍)?转|\b(?:turn(?:s|ing)? (?:her|his|their|the) head|look(?:s|ing)? back)\b/i],
    ['downward_gaze', /垂眸|垂眼|(?:目光|视线)向下|看向?下方|\b(?:looking|gazing|gaze) down\b/i, 'pose.gaze.direction', 'down'],
    ['upward_gaze', /仰望|抬眼|目光向上|看向?上方|\b(?:looking|gazing|gaze) up\b/i, 'pose.gaze.direction', 'up'],
    ['gaze_left', /(?:目光|视线|看)向?左|\b(?:looking|gazing|gaze) (?:to (?:the )?)?left\b/i, 'pose.gaze.direction', 'left'],
    ['gaze_right', /(?:目光|视线|看)向?右|\b(?:looking|gazing|gaze) (?:to (?:the )?)?right\b/i, 'pose.gaze.direction', 'right'],
    ['direct_gaze', /直视镜头|看(?:向|着)?镜头|\b(?:direct gaze|looking (?:at|into) (?:the )?(?:camera|lens))\b/i, 'pose.gaze.targetClass', 'camera'],
    ['reaching', /伸(?:出)?手|伸向|探手|(?:按|摁|压)(?:住|下)?[^。，,]{0,6}(?:按钮|按键|电梯钮|开关)|\breach(?:es|ing)? (?:for|toward[s]?|out)\b/i],
    ['pressing', /(?:按|摁|压)(?:住|下)|\bpress(?:es|ing)? (?:a |the )?(?:button|switch|key)\b/i],
    ['adjusting_cuff', /(?:系|扣|整理)(?:紧|好)?袖口|\b(?:fasten|adjust)(?:ing)? (?:a |the |her |his )?cuff\b/i],
    ['shoulder_support', /(?:肩膀|肩部|一侧肩)(?:轻轻|轻)?(?:靠|倚)(?!近)|\b(?:leaning|lean) (?:a |her |his )?shoulder\b/i],
    ['collar_contact', /(?:碰|触|捏|拉|理)(?:了|着|住)?衣领|\b(?:touch|adjust)(?:ing)? (?:a |the |her |his )?collar\b/i],
    ['hand_contact', /(?:手指|手掌|指尖|手背|手)(?:轻轻|轻)?(?:按|摁|压|贴|触|扶|搭|握|碰)|\b(?:fingers?|hand) (?:touch(?:es|ing)?|press(?:es|ing)?|on)\b/i],
    ['holding', /手(?:里|中)?(?:拿|握|捧|捏)|握着|拿着|捏着|\bhold(?:s|ing)?\b/i],
    ['hand_detail', /手部特写|手的特写|手指特写|\b(?:hand detail|close[- ]?up of (?:the )?hands?)\b/i],
    ['weight_shift', /重心(?:落在|移到|偏向)|单腿承重|\bweight (?:shift|on one leg)\b/i],
  ],
  composition: [
    ['portrait', /肖像|人像|写真|\bportraits?\b/i],
    ['environmental_portrait', /环境(?:人像|肖像)|\benvironmental portraits?\b/i],
    ['convenience_store', /便利店|便利商店|\b(?:convenience|corner) store\b/i, 'scene.environmentClass', 'convenience store'],
    ['street', /街头|街边|街上|街道|\bstreets?\b/i, 'scene.environmentClass', 'street'],
    ['street', /街拍/],
    ['interior', /室内|屋(?:内|里)|店内|房(?:内|间)|\b(?:indoors?|interior|(?:in|inside) (?:an? |the )?(?:\w+ )?room)\b/i, 'scene.indoorOutdoor', 'indoor'],
    ['exterior', /室外|户外|露天|外景|\b(?:outdoor[s]?|exterior)\b/i, 'scene.indoorOutdoor', 'outdoor'],
    ['studio', /影棚|摄影棚|棚拍|棚内|\bstudio\b/i, 'scene.environmentClass', 'studio'],
    ['night', /夜(?:晚|景|间|色|里|幕)|雨夜|深夜|入夜|\b(?:night(?:time)?|after dark)\b/i],
    ['day', /白天|日间|日景|\bdaytime\b/i],
    ['window_frame', /窗(?:框|边|台|前|旁)|玻璃(?:窗|门|墙)|靠(?:着|在)?玻璃|\b(?:window[- ]frame|by (?:the |a )?window|storefront glass|plate glass)\b/i],
    ['doorway', /门框|门廊|门洞|门口|\b(?:doorway|door frame|threshold)\b/i],
    ['full_body', /全身|\bfull[- ](?:body|length)\b/i],
    ['half_body', /半身|齐腰|\b(?:half[- ]body|waist[- ]up)\b/i],
    ['close_up', /特写|近景|\b(?:close[- ]?up|tight crop)\b/i],
    ['negative_space', /留白|负空间|(?:大片|大面积|大块)(?:的)?(?:空地|空墙|空白|空处)|\b(?:negative space|empty space)\b/i],
    ['off_center', /偏心|偏离中心|偏[左右](?:构图|位置)?|人物在[左右]侧|不居中|\boff[- ]cent(?:er|re)\b/i],
    ['centered', /(?<!不)居中|中心构图|\bcent(?:ered|red) (?:composition|subject|framing)\b/i],
    ['wide_shot', /远景|广角全景|\bwide shot\b/i],
    ['leading_lines', /引导线|透视线|\bleading lines?\b/i],
    ['diagonal', /对角线|斜线构图|\bdiagonal (?:axis|line|composition)\b/i],
    ['plain_backdrop', /纯色背景|素色背景|无缝背景|\b(?:plain|seamless) backdrop\b/i],
  ],
  lighting: [
    ['window_light', /窗(?:户|外|边)?(?:的)?(?:柔|硬|侧|自然)?光|\bwindow light(?:ing)?\b/i],
    ['hard_light', /硬(?:质|边|侧)?光|硬(?:边)?(?:阴影|投影|影子)|硬闪|清晰(?:的)?(?:投影|阴影|影子)|\b(?:hard|harsh|sharp[- ]edged)[- ](?:side[- ]|street[- ])?(?:light(?:ing)?|flash|shadows?)\b/i],
    ['soft_light', /柔(?:和|漫射)?(?:窗|侧)?光|软光|漫射光|柔和(?:的)?阴影|\b(?:soft|diffused?)[- ](?:window[- ]|studio[- ])?(?:light(?:ing)?|shadows?)\b/i],
    ['side_light', /侧光|侧(?:窗|面)?(?:的)?(?:硬|柔|窗|主)?光|光从侧面|光落在脸侧|\b(?:side[- ]lit|side[- ]light(?:ing)?|sidelight(?:ing)?)\b/i],
    ['left_light', /左(?:侧|方|边)(?:的)?(?:硬|柔|窗|主|侧)?光|(?:主光|光线)(?:来)?自左|\b(?:light(?:ing)?|key) from (?:the |camera )?left\b|\b(?:camera[- ]left|left[- ]side) (?:light|key)\b/i, 'lighting.key.direction', 'left'],
    ['right_light', /右(?:侧|方|边)(?:的)?(?:硬|柔|窗|主|侧)?光|(?:主光|光线)(?:来)?自右|\b(?:light(?:ing)?|key) from (?:the |camera )?right\b|\b(?:camera[- ]right|right[- ]side) (?:light|key)\b/i, 'lighting.key.direction', 'right'],
    ['front_light', /正面(?:硬|柔|主)?光|顺光|\b(?:front(?:al)?[- ]light(?:ing)?|front[- ]lit)\b/i, 'lighting.key.direction', 'front'],
    ['backlight', /逆光|背光|\bback[- ]?light(?:ing)?\b|\bbacklit\b/i, 'lighting.key.direction', 'back'],
    ['practical_light', /实景光|现场灯|店内灯|荧光灯|霓虹灯|\b(?:practical lights?|fluorescent lights?|neon lights?)\b/i],
    ['mixed_light', /混合(?:照明|光)|冷暖混光|\bmixed light(?:ing)?\b/i],
    ['low_ambient', /低环境光|昏暗环境|\blow ambient(?: light)?\b/i],
    ['direct_flash', /直闪|硬闪|直(?:打|射)闪光|机顶闪光|\b(?:direct|on[- ]camera|hard)[- ]flash\b/i],
    ['cast_shadow', /投影|投下(?:了)?影子|(?:墙上|墙面|地上|地面)[^。，,；;]{0,8}(?:阴影|影子)|\b(?:cast shadow|shadow on (?:the |a )?wall)\b/i],
    ['reflected_light', /反射光|反光补光|\b(?:reflected|bounced) light\b/i],
    ['daylight', /日光|阳光|\b(?:daylight|sunlight)\b/i],
  ],
  photo_look: [
    ['black_white', /黑白(?!格|条纹|相间|衣服|穿搭|配饰)|灰(?:度|阶)|\b(?:black[- ]?(?:and|&)[- ]?white|b&w|gr[ae]yscale)\b(?![- ](?:striped|checkered|shirt|coat|outfit|clothes|dress)\b)/i, 'color.saturation', 0],
    ['monochrome', /单色(?:调|摄影|肖像)|\bmonochrom(?:e|atic)\b/i],
    ['muted', /低饱和|降低饱和|克制(?:的)?色彩|\b(?:muted|desaturated|low[- ]saturation)\b/i],
    ['high_saturation', /高饱和|鲜艳|\b(?:vivid|high[- ]saturation|highly saturated)\b/i],
    ['grain', /颗粒|\bgrain(?:y)?\b/i],
    ['low_key', /暗调|低调布光|\blow[- ]key\b/i],
    ['sepia', /棕褐色调|褐调|\bsepia\b/i],
    ['selective_focus', /选择性对焦|背景虚化|\b(?:selective focus|blurred background)\b/i],
    ['natural_skin', /(?:自然|真实)(?:的)?(?:肤质|皮肤)|(?:皮肤|肌肤|肤质)(?:细节|纹理|质感)|毛孔|\b(?:natural skin|skin texture|visible pores)\b/i],
    ['natural_texture', /真实一点|真实感|真实摄影|实拍感|实拍质感|\b(?:realistic|true[- ]to[- ]life|natural texture)\b/i],
    ['beauty', /美妆|美容肖像|\bbeauty\b/i],
    ['fashion', /时装|时尚|\bfashion\b/i],
    ['documentary', /纪实|抓拍|\b(?:documentary|candid)\b/i],
    ['editorial', /杂志感|杂志(?:设计|风格)|\beditorial\b/i],
    ['hdr', /\bhdr\b/i],
    ['skin_smoothing', /磨皮|\b(?:skin smoothing|airbrushed skin|smooth(?:ed)? skin)\b/i],
    ['eye_level', /平视|视平线|\beye[- ]level\b/i, 'camera.cameraHeight', 'eye'],
    ['low_camera', /低机位|\blow camera (?:position|height)\b/i, 'camera.cameraHeight', 'low'],
    ['high_camera', /高机位|\bhigh camera (?:position|height)\b/i, 'camera.cameraHeight', 'high'],
    ['shallow_depth', /浅景深|\bshallow (?:depth(?: of field)?|focus)\b/i, 'camera.depthOfField', 'shallow'],
    ['deep_depth', /深景深|大景深|\bdeep (?:depth(?: of field)?|focus)\b/i, 'camera.depthOfField', 'deep'],
  ],
};

const identityLock = /固定(?:同一)?(?:人物|角色|身份|模特)|同一?(?:个|位|名)?(?:人物|人|模特|女生|角色)|(?:人物|身份|模特)(?:保持)?(?:不变|一致)|\b(?:same|original|fixed|locked) (?:person|woman|man|model|character|identity)\b/i;
const wardrobeLock = /(?:固定|同一?套|同款)(?:服装|衣服|穿搭|造型|衣着|[^，,。；;]{0,4}(?:风衣|外套|套装))|(?:服装|造型|衣服|穿搭)(?:保持)?(?:不变|一致)|\b(?:same|original|fixed|locked) (?:wardrobe|outfit|clothes|clothing)\b/i;
const binding = /保留|保持|固定|只许|必须|务必|仅用|\b(?:keep|preserve|maintain|must|only)\b/i;
const uncertain = /不确定|未(?:指定|定)|不指定|不限|待定|都(?:行|可)|任选|还是|或|\b(?:either|or|unknown|uncertain|unspecified|undecided|not (?:sure|certain))\b/i;
const clauseBreak = /[，,。;；！？!?\n]+|\.(?=\s|$)/u;
const contrast = /但(?:是)?|然而|而是|改(?:用|为|成)|并(?=使用|保留|保持)|\b(?:but|instead use|and (?=use|keep|preserve|prefer)|with (?=either))\b/iu;
const negation = /不要|不必|不需要|不使用|不采用|不想要?|不允许|不用|不加|不带|不拍|不(?=磨皮)|请勿|禁止|避免|拒绝|去掉|别(?:用|拍|加)|无(?=颗粒|闪光|磨皮)|\b(?:without|avoid|never|no|don['’]t|not(?! (?:sure|certain)\b))\b/iu;
const axisLists = () => Object.fromEntries(Object.keys(vocabulary).map(role => [role, []]));

function partsOf(clause) {
  const parts = [];
  for (const phrase of clause.split(contrast)) {
    const marker = negation.exec(phrase);
    if (!marker) {
      parts.push({text:phrase, negative:false});
      continue;
    }
    const before = phrase.slice(0, marker.index), after = phrase.slice(marker.index + marker[0].length);
    if (after.trim()) parts.push({text:before, negative:false}, {text:after, negative:true});
    else parts.push({text:before, negative:true});
  }
  return parts.filter(part => part.text.trim());
}

const numbers = {一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10,
  one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10};
const countedPeople = /(\d+|[零一二两三四五六七八九十百千]+)\s*(?:位|名|个)?(?:人物?|模特|女生|男生|女性|男性)|\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten) (?:people|persons?|subjects?|figures?|models?|women|men)\b/gi;

function subjectCount(text) {
  const counts = new Set();
  for (const match of text.matchAll(countedPeople)) {
    const token = (match[1] ?? match[2]).toLowerCase();
    const tens = /^([二两三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(token);
    const count = tens ? (numbers[tens[1]] ?? 1) * 10 + (numbers[tens[2]] ?? 0) : (numbers[token] ?? Number(token));
    if (Number.isSafeInteger(count) && count > 0) counts.add(count);
  }
  if (/单人|独照|\b(?:solo|a (?:woman|man|person|model|subject)|single (?:person|figure|subject|model))\b/i.test(text)) counts.add(1);
  if (/双人|情侣合影|\bduo\b/i.test(text)) counts.add(2);
  if (counts.size === 1) return [...counts][0];
  return null;
}

function buildQueries(aspectRatio, count, matches, avoided) {
  const queries = [{role:'composition', aspectRatio}];
  const values = new Map();
  for (const {role, cue:[tag,,field,value]} of matches) {
    if (!field || avoided[role].includes(tag)) continue;
    if (!values.has(field)) values.set(field, new Set());
    values.get(field).add(value);
  }
  if (count > 0 && count <= 100) queries.push({role:'pose', subjectCount:count});
  for (const [field, alternatives] of values) {
    if (alternatives.size !== 1) continue;
    const [axis, key, child] = field.split('.');
    const [value] = alternatives;
    const role = axis === 'color' || axis === 'tone' ? 'grade' : axis;
    queries.push({role, [axis]:{[key]:child ? {[child]:value} : value}});
  }
  return queries;
}

/** Compile a normalized Skill request into explicit photographic cues and structured search criteria. */
export function parseIntent(request) {
  const {brief, mode, aspectRatio, outputCount} = request;
  const axes = axisLists(), avoid = axisLists(), matches = [], positive = [];
  const constraints = new Set(request.constraints ?? []);
  for (const source of [brief, ...constraints]) {
    for (const original of source.split(clauseBreak).map(part => part.trim()).filter(Boolean)) {
      const clause = original.normalize('NFKC');
      const parts = partsOf(clause);
      if (parts.some(part => part.negative) || binding.test(clause) || identityLock.test(clause) || wardrobeLock.test(clause)) {
        constraints.add(original);
      }
      for (const {text, negative} of parts) {
        if (!negative && uncertain.test(text)) continue;
        if (!negative) positive.push(text);
        const target = negative ? avoid : axes;
        for (const [role, cues] of Object.entries(vocabulary)) {
          for (const cue of cues) {
            const [tag, expression] = cue;
            if (!expression.test(text)) continue;
            if (!target[role].includes(tag)) target[role].push(tag);
            if (!negative) matches.push({role, cue});
          }
        }
      }
    }
  }

  const supplied = positive.join('。');
  if (avoid.photo_look.includes('monochrome') && !avoid.photo_look.includes('black_white')) avoid.photo_look.push('black_white');
  for (const role of Object.keys(axes)) axes[role] = axes[role].filter(tag => !avoid[role].includes(tag));
  const add = (role, tag) => {
    if (!axes[role].includes(tag) && !avoid[role].includes(tag)) axes[role].push(tag);
  };
  if (axes.photo_look.includes('monochrome') &&
      !/色调|褐|蓝|绿|黄|红|紫|\b(?:sepia|blue|cyan|green|yellow|red|orange|pink|purple|toned)\b/i.test(supplied)) {
    add('photo_look', 'black_white');
  }
  if (axes.pose.includes('walking')) add('pose', 'motion');
  // Direct flash plus a requested cast shadow is a search cue for hard light, without a
  // numerical hardness or an assumed position for the flash relative to the lens.
  if (axes.lighting.includes('direct_flash') && axes.lighting.includes('cast_shadow') &&
      !axes.lighting.includes('soft_light')) add('lighting', 'hard_light');
  if (axes.composition.includes('convenience_store') && axes.composition.includes('night')) {
    if (!axes.lighting.length) {
      for (const tag of ['practical_light','low_ambient','mixed_light']) add('lighting', tag);
    }
    if (axes.pose.length || axes.composition.includes('portrait')) add('composition', 'environmental_portrait');
  }
  if (axes.photo_look.includes('natural_texture') &&
      /女生|男生|人物|模特|肖像|人像|\b(?:portrait|woman|man|person|model)\b/i.test(supplied)) add('photo_look', 'natural_skin');
  const count = subjectCount(supplied);
  const lens = lensIntent(request.lens ?? lensFromClauses(positive));
  if (lens) {
    axes.lens = lens.tags;
    if (lens.height) {
      const tag = {eye:'eye_level',low:'low_camera',high:'high_camera'}[lens.height];
      add('photo_look',tag);
      matches.push({role:'photo_look',cue:vocabulary.photo_look.find(cue=>cue[0]===tag)});
    }
  }
  return {
    brief, mode,
    ...(lens ? {lens} : {}),
    subject:{
      count,
      identityRequired:Boolean(request.characterId || request.identityRefs?.length || identityLock.test(supplied)),
      wardrobeRequired:Boolean(request.wardrobeLookId || request.wardrobeRefs?.length || wardrobeLock.test(supplied)),
    },
    output:{aspectRatio, count:outputCount}, constraints:[...constraints], axes, avoid,
    queries:buildQueries(aspectRatio, count, matches, avoid),
  };
}
