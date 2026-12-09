import { createHash, randomInt, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function shuffled(values) {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index--) {
    const next = randomInt(index + 1);
    [copy[index], copy[next]] = [copy[next], copy[index]];
  }
  return copy;
}

function checkOrder(ids, order) {
  if (!Array.isArray(order) || order.length !== ids.length ||
      new Set(order).size !== ids.length || order.some(id => !ids.includes(id))) {
    throw new Error('Order must contain each candidate ID exactly once');
  }
}

/** Store this map privately. The raster renderer receives labels, source paths and pixel hashes only. */
export function createContactSheet(session, candidates, order) {
  if (typeof session?.sessionId !== 'string' || !session.sessionId.trim()) throw new Error('Missing session ID');
  if (!Array.isArray(candidates) || candidates.length === 0) throw new Error('At least one candidate is required');
  const ids = candidates.map(candidate => candidate.candidateId);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error('Distinct candidate IDs required');
  }
  const hashes = candidates.map(candidate => candidate.sha256);
  if (hashes.some(hash => !/^[a-f0-9]{64}$/.test(hash)) || new Set(hashes).size !== hashes.length) {
    throw new Error('Distinct image SHA-256 digests required');
  }
  const chosen = order === undefined ? shuffled(ids) : order;
  checkOrder(ids, chosen);
  const byId = new Map(candidates.map(candidate => [candidate.candidateId, candidate]));
  return { format: 'photostar/blind-contact@1', sessionId: session.sessionId,
    slots: chosen.map((candidateId, index) => ({ label: String(index+1).padStart(2,'0'), candidateId, sha256: byId.get(candidateId).sha256 })) };
}

async function existingMap(path) {
  try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function validateSaved(saved, session, candidates, order) {
  if (saved.format !== 'photostar/blind-contact@1' || saved.sessionId !== session.sessionId || !Array.isArray(saved.slots)) {
    throw new Error('Private map does not belong to this blind session');
  }
  const intended = createContactSheet(session, candidates, order ?? saved.slots.map(slot => slot.candidateId));
  if (saved.slots.length !== candidates.length || saved.slots.some((slot, index) =>
    ['label', 'candidateId', 'sha256'].some(key => slot[key] !== intended.slots[index][key]))) {
    throw new Error('Private map conflicts with the requested order or original image bytes');
  }
  return intended;
}

function scratch(path, ext) {
  return join(dirname(path), '.' + basename(path) + '.' + randomUUID() + ext);
}

async function publishOnce(temp, path) {
  try { await link(temp, path); return true; }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

async function renderSheet(file, slots) {
  const {createCanvas,loadImage} = await import('@napi-rs/canvas');
  const columns = Math.min(4, Math.ceil(Math.sqrt(slots.length)));
  const cellWidth = 240, cellHeight = 270, padding = 12, labelHeight = 26;
  const width = columns * cellWidth, height = Math.ceil(slots.length / columns) * cellHeight;
  const canvas = createCanvas(width,height), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f5f5f3';
  ctx.fillRect(0,0,width,height);
  ctx.font = '16px sans-serif';
  for (const [i,slot] of slots.entries()) {
    const bytes = await readFile(slot.path);
    if (sha256(bytes) !== slot.sha256) throw new Error('Candidate changed during sheet rendering');
    const image = await loadImage(bytes);
    const x = (i % columns) * cellWidth, y = Math.floor(i / columns) * cellHeight;
    const innerWidth = cellWidth - 2*padding, innerHeight = cellHeight - 2*padding - labelHeight;
    const scale = Math.min(innerWidth/image.width,innerHeight/image.height);
    const w = image.width*scale, h = image.height*scale;
    ctx.drawImage(image,x+padding+(innerWidth-w)/2,y+padding+(innerHeight-h)/2,w,h);
    ctx.fillStyle = '#222222';
    ctx.fillText(slot.label,x+padding,y+cellHeight-padding);
  }
  await writeFile(file,canvas.toBuffer('image/jpeg',92),{flag:'wx'});
  return {width,height};
}

export async function writeBlindContactSheet(session, { sheetPath, mapPath, baseDir = '.' }) {
  const output = resolve(sheetPath), privateFile = resolve(mapPath);
  if (!['.jpg', '.jpeg'].includes(extname(output).toLowerCase()) || extname(privateFile).toLowerCase() !== '.json') {
    throw new Error('Specify a public JPEG path and a separate private JSON path');
  }
  if (!Array.isArray(session?.candidates) || session.candidates.length === 0) throw new Error('At least one candidate is required');
  const candidates = await Promise.all(session.candidates.map(async item => {
    const path = resolve(baseDir, item.path);
    if (path === output || path === privateFile) throw new Error('Outputs must differ from all candidate paths');
    return { candidateId: item.candidateId, path, sha256: sha256(await readFile(path)) };
  }));
  const paths = new Map(candidates.map(candidate => [candidate.candidateId, candidate.path]));
  await Promise.all([mkdir(dirname(output), { recursive: true }), mkdir(dirname(privateFile), { recursive: true })]);
  const saved = await existingMap(privateFile);
  let map = saved ? validateSaved(saved, session, candidates, session.order) : createContactSheet(session, candidates, session.order);
  const tempImage = scratch(output, '.jpg'), tempMap = scratch(privateFile, '.json');
  const draw = chosen => renderSheet(tempImage, chosen.slots.map(slot => ({
    label: slot.label, path: paths.get(slot.candidateId), sha256: slot.sha256
  })));
  try {
    let geometry = await draw(map);
    if (!saved) {
      await writeFile(tempMap, JSON.stringify(map, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      if (!await publishOnce(tempMap, privateFile)) {
        const winner = validateSaved(await existingMap(privateFile), session, candidates, session.order);
        if (winner.slots.some((slot, i) => slot.candidateId !== map.slots[i].candidateId)) {
          await unlink(tempImage);
          geometry = await draw(winner);
        }
        map = winner;
      }
    }
    if (!await publishOnce(tempImage, output) && sha256(await readFile(output)) !== sha256(await readFile(tempImage))) {
      throw new Error('An unrelated JPEG already exists at the requested output path');
    }
    return { sheetPath: output, candidateCount: map.slots.length, ...geometry };
  } finally {
    for (const path of [tempImage, tempMap]) {
      try { await unlink(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}
