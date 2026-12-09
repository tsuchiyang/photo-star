import {readFile, mkdir, mkdtemp, rename, rm, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {createCanvas, GlobalFonts, loadImage} from '@napi-rs/canvas';
import {initializeCanvas, readPsd, writePsdBuffer} from 'ag-psd';
import {selectedExposure} from './finishing.mjs';
import {sha256} from './sources.mjs';

initializeCanvas(createCanvas);
const check = (condition, message) => { if (!condition) throw new Error(message); };
const between = (x, min, max) => Number.isFinite(x) && x >= min && x <= max;
const pixels = ctx => ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
const rgbaSha = data => sha256(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
const modes = {normal:'source-over', multiply:'multiply', screen:'screen', 'soft light':'soft-light'};
const profilePath = process.platform === 'win32' && process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32/spool/drivers/color/sRGB Color Space Profile.icm') : null;

function colorOf(hex) {
  check(typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex), 'Expected a #RRGGBB ink colour');
  const n = Number.parseInt(hex.slice(1), 16);
  return {r:(n >> 16) & 255, g:(n >> 8) & 255, b:n & 255};
}

function subjectMask(width, height, points, softness = 0) {
  check(Array.isArray(points) && points.length >= 3 && points.every(p => Array.isArray(p) && p.length === 2 &&
    between(p[0],0,width) && between(p[1],0,height)), 'Subject outline must follow the photo in document pixels');
  const ctx = createCanvas(width,height).getContext('2d');
  check(between(softness,0,Math.min(width,height)/4), 'Invalid subject mask edge softness');
  ctx.fillStyle = 'white';
  ctx.fillRect(0,0,width,height);
  ctx.fillStyle = 'black';
  if (softness) ctx.filter = 'blur('+softness+'px)';
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const p of points.slice(1)) ctx.lineTo(...p);
  ctx.closePath();
  ctx.fill();
  return pixels(ctx);
}

function drawType(ctx, row) {
  const {contents, family, postScriptName, size, x, y, scaleX = 1, angle = 0} = row;
  check(typeof contents === 'string' && contents.trim() && !/[\r\n]/u.test(contents) &&
    typeof family === 'string' && GlobalFonts.has(family) && typeof postScriptName === 'string' && postScriptName.trim(),
    'Point type requires one line of copy, an installed font family and its PostScript name');
  check(between(size,1,10000) && Number.isFinite(x) && Number.isFinite(y) && between(scaleX,0.05,10) &&
    between(angle,-360,360), 'Invalid point type geometry');
  const fillColor = colorOf(row.color);
  const r = angle * Math.PI / 180;
  const transform = [scaleX*Math.cos(r),scaleX*Math.sin(r),-Math.sin(r),Math.cos(r),x,y];
  ctx.setTransform(...transform);
  ctx.font = size + 'px "' + family.replace(/"/g,'') + '"';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = row.color;
  ctx.fillText(contents,0,0);
  ctx.resetTransform();
  return {text:contents, transform, shapeType:'point', orientation:'horizontal', antiAlias:'smooth',
    style:{font:{name:postScriptName},fontSize:size,fillColor}, paragraphStyle:{justification:'left'}};
}

function drawDots(ctx, row) {
  const {rect, pitch, radius} = row;
  check(Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite) && rect[2] > 0 && rect[3] > 0 &&
    rect[0] >= 0 && rect[1] >= 0 && rect[0]+rect[2] <= ctx.canvas.width && rect[1]+rect[3] <= ctx.canvas.height &&
    between(pitch,3,300) && between(radius,0.5,pitch/2), 'Invalid halftone area, pitch or dot radius');
  colorOf(row.color);
  ctx.fillStyle = row.color;
  ctx.save();
  ctx.beginPath();
  ctx.rect(...rect);
  ctx.clip();
  for (let line=0, y=rect[1]; y<rect[1]+rect[3]+radius; line++, y+=pitch) {
    ctx.beginPath();
    for (let x=rect[0]+(line%2)*pitch/2; x<rect[0]+rect[2]+radius; x+=pitch) {
      ctx.moveTo(x+radius,y);
      ctx.arc(x,y,radius,0,2*Math.PI);
    }
    ctx.fill();
  }
  ctx.restore();
}

async function stampedTexture(ctx, row, base) {
  check(typeof row.file === 'string' && row.file.trim() && /^[a-f0-9]{64}$/.test(row.sha256), 'A texture needs its file and SHA-256');
  const bytes = await readFile(resolve(base,row.file));
  check(sha256(bytes) === row.sha256, 'Texture digest changed');
  const texture = await loadImage(bytes);
  check(texture.width === ctx.canvas.width && texture.height === ctx.canvas.height, 'Texture dimensions differ from the photo');
  ctx.drawImage(texture,0,0);
}

export async function composeEditorial(source, plan, base) {
  check(plan?.version === 1 && plan.sourceSha256 === sha256(source), 'Editorial plan differs from the chosen original');
  check(Array.isArray(plan.layers) && plan.layers.length > 0, 'The editorial needs at least one layer');
  const photo = await loadImage(source);
  const {width,height} = photo;
  const composite = createCanvas(width,height).getContext('2d');
  composite.drawImage(photo,0,0);
  const original = pixels(composite);
  const children = [{name:'Photo / Original',imageData:original}];
  const mask = plan.subjectOutline && subjectMask(width,height,plan.subjectOutline,plan.edgeSoftnessPx);
  const names = new Set([children[0].name]);
  const layers = [];
  for (const row of plan.layers) {
    check(row && typeof row.name === 'string' && row.name.trim() && !names.has(row.name), 'Layer names must be unique');
    names.add(row.name);
    const {opacity = 1, blendMode = 'normal', behindSubject = false} = row;
    check(between(opacity,0.01,1) && Object.hasOwn(modes,blendMode) && typeof behindSubject === 'boolean', 'Invalid layer blending');
    const ctx = createCanvas(width,height).getContext('2d');
    const layer = {name:row.name,opacity,blendMode};
    if (row.type === 'text') layer.text = drawType(ctx,row);
    else if (row.type === 'halftone') drawDots(ctx,row);
    else if (row.type === 'texture') await stampedTexture(ctx,row,base);
    else throw new Error('Unknown editorial layer type: '+row.type);
    const ink = pixels(ctx);
    layer.imageData = ink;
    let covered = 0, visible = 0;
    if (behindSubject) {
      check(mask, 'Behind-subject type or effects require a subject outline');
      layer.mask = {left:0,top:0,defaultColor:255,positionRelativeToLayer:false,imageData:mask};
      const masked = ctx.createImageData(width,height);
      masked.data.set(ink.data);
      for (let i=0; i<ink.data.length; i+=4) {
        if (!ink.data[i+3]) continue;
        if (mask.data[i] < 255) covered++;
        masked.data[i+3] = Math.round(ink.data[i+3]*mask.data[i]/255);
        if (masked.data[i+3]) visible++;
      }
      check(covered && visible, 'The subject must hide some ink and leave some visible: '+row.name);
      ctx.putImageData(masked,0,0);
    } else check(ink.data.some((v,i)=>i%4===3 && v>0), 'No visible ink on the page: '+row.name);
    composite.globalAlpha = opacity;
    composite.globalCompositeOperation = modes[blendMode];
    composite.drawImage(ctx.canvas,0,0);
    children.push(layer);
    layers.push({name:row.name,type:row.type,opacity,blendMode,behindSubject,
      ...(layer.text ? {contents:layer.text.text,font:row.postScriptName} : {}), ...(behindSubject ? {covered,visible} : {})});
  }
  const imageData = pixels(composite);
  const iccProfile = profilePath ? await readFile(profilePath).catch(e=>{if(e.code!=='ENOENT')throw e;}) : undefined;
  const psd = writePsdBuffer({width,height,children,imageData,imageResources:{iccProfile}}, {trimImageData:false,noBackground:true});
  const doc = readPsd(psd,{useImageData:true,skipThumbnail:true});
  check(doc.width===width && doc.height===height && doc.children.length===children.length &&
    rgbaSha(doc.children[0].imageData.data)===rgbaSha(original.data) &&
    rgbaSha(doc.imageData.data)===rgbaSha(imageData.data), 'The PSD changed the base or merged pixels');
  for (const [i,expected] of layers.entries()) {
    const read = doc.children[i+1];
    check(read.name===expected.name && read.text?.text===expected.contents &&
      (!expected.font || read.text.style.font.name===expected.font) && read.blendMode===expected.blendMode &&
      Math.abs(read.opacity-expected.opacity)<=1/255 && Boolean(read.mask)===expected.behindSubject &&
      (!read.mask || rgbaSha(read.mask.imageData.data)===rgbaSha(mask.data)), 'PSD layer readback failed: '+expected.name);
  }
  return {psd, preview:composite.canvas.toBuffer('image/png'), width,height,layers};
}

export async function editorialPrepared(runDir, {layoutFile,outputDir} = {}) {
  check(typeof layoutFile === 'string' && layoutFile.trim(), 'Provide an editorial layoutFile');
  const {selection} = await selectedExposure(runDir);
  const [source,layout] = await Promise.all([readFile(selection.path),readFile(layoutFile)]);
  const inputHash=sha256(source), layoutHash=sha256(layout);
  check(inputHash===selection.candidateSha256, 'The reviewed photograph changed');
  const plan = JSON.parse(layout.toString('utf8').replace(/^\uFEFF/,''));
  const dest = join(resolve(outputDir ?? runDir),'editorial');
  const paths = {psd:join(dest,'edition.psd'),preview:join(dest,'preview.png'),receipt:join(dest,'layers.json')};
  const existing = async () => {
    const receipt = JSON.parse(await readFile(paths.receipt,'utf8'));
    check(receipt.sourceSha256===inputHash && receipt.layoutSha256===layoutHash &&
      receipt.psdSha256===sha256(await readFile(paths.psd)) && receipt.previewSha256===sha256(await readFile(paths.preview)),
      'This directory already contains a different editorial edition');
    // A previous export must not hide changes to an external texture.
    for (const row of plan.layers.filter(r=>r.type==='texture')) {
      check(sha256(await readFile(resolve(dirname(resolve(layoutFile)),row.file)))===row.sha256, 'Texture digest changed');
    }
    return {...receipt,files:paths};
  };
  try { return await existing(); } catch(e) { if(e.code!=='ENOENT')throw e; }
  const {psd,preview,...details} = await composeEditorial(source,plan,dirname(resolve(layoutFile)));
  const receipt = {backend:'layered-psd-writer', structurallyReopened:true, sourceSha256:inputHash,layoutSha256:layoutHash,
    psdSha256:sha256(psd),previewSha256:sha256(preview),...details};
  await mkdir(dirname(dest),{recursive:true});
  const stage = await mkdtemp(join(dirname(dest),'.edition-'));
  try {
    await Promise.all([writeFile(join(stage,'edition.psd'),psd),writeFile(join(stage,'preview.png'),preview),
      writeFile(join(stage,'layers.json'),JSON.stringify(receipt,null,2)+'\n')]);
    try { await rename(stage,dest); }
    catch(e) { if(!['EEXIST','ENOTEMPTY','EPERM'].includes(e.code))throw e; return await existing(); }
  } finally { await rm(stage,{recursive:true,force:true}); }
  return {...receipt,files:paths};
}
