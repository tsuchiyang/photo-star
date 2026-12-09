import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, link, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';

const bridge = fileURLToPath(new URL('./bridge.ps1', import.meta.url));
const renderer = await readFile(new URL('./render.jsx', import.meta.url), 'utf8');
const required = (condition, message) => { if (!condition) throw new Error(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const json = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
const digest = data => createHash('sha256').update(data).digest('hex');
async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function exists(path) {
  try { await access(path); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
// Check the container itself because Photoshop can assign its working profile when opening untagged images.
export async function inputProfile(path) {
  const handle = await open(path, 'r');
  try {
    const length = (await handle.stat()).size;
    async function bytes(offset, count) {
      const data = Buffer.alloc(count);
      required((await handle.read(data,0,count,offset)).bytesRead === count, 'Truncated image metadata');
      return data;
    }
    const magic = await bytes(0,8);
    if (magic.equals(Buffer.from('89504e470d0a1a0a','hex'))) {
      let tagged = false;
      for (let pos = 8; pos + 12 <= length;) {
        const head = await bytes(pos,8), size = head.readUInt32BE(), type = head.toString('ascii',4);
        required(pos + size + 12 <= length, 'Invalid PNG chunk');
        if (type === 'iCCP') return 'embedded-icc';
        if (type === 'sRGB') tagged = true;
        if (type === 'IDAT') return tagged ? 'declared-srgb' : 'untagged';
        pos += size + 12;
      }
    } else if (magic.readUInt16BE() === 0xffd8) {
      for (let pos = 2; pos + 4 <= length;) {
        const head = await bytes(pos,4), marker = head[1], size = head.readUInt16BE(2);
        required(head[0] === 255, 'Invalid JPEG marker');
        if (marker === 255) { pos++; continue; }
        if (marker === 0xda || marker === 0xd9) return 'untagged';
        required(size >= 2 && pos + size + 2 <= length, 'Invalid JPEG segment');
        if (marker === 0xe2 && size >= 16 && (await bytes(pos+4,12)).toString('ascii') === 'ICC_PROFILE\0') return 'embedded-icc';
        pos += size + 2;
      }
    }
    throw new Error('Expected a valid PNG or JPEG');
  } finally { await handle.close(); }
}
// Embed the exact PSD ICC without decoding or re-encoding the native composite.
export async function embedPsdProfile(psdPath, pngPath) {
  const psd = await open(psdPath,'r');
  let profile;
  try {
    async function bytes(offset,n) {
      const data = Buffer.alloc(n);
      required((await psd.read(data,0,n,offset)).bytesRead === n, 'Truncated Photoshop image resources');
      return data;
    }
    const header = await bytes(0,30);
    required(header.toString('ascii',0,4) === '8BPS' && header.readUInt16BE(4) === 1, 'Expected a Photoshop PSD');
    let p = 30 + header.readUInt32BE(26);
    const end = p + 4 + (await bytes(p,4)).readUInt32BE();
    p += 4;
    while (p < end) {
      const resource = await bytes(p,7);
      required(resource.toString('ascii',0,4) === '8BIM', 'Invalid Photoshop image resource');
      const nameBytes = Math.ceil((1+resource[6])/2)*2;
      const size = (await bytes(p+6+nameBytes,4)).readUInt32BE();
      p += 10 + nameBytes;
      required(p + size <= end, 'Invalid Photoshop resource size');
      if (resource.readUInt16BE(4) === 1039) {
        required(size >= 128 && size < 16*1024*1024, 'Unexpected ICC profile size');
        profile = await bytes(p,size);
        break;
      }
      p += size + size%2;
    }
  } finally { await psd.close(); }
  required(profile && profile.toString('ascii',36,40) === 'acsp', 'PSD lacks its expected ICC profile');
  const original = await readFile(pngPath);
  required(original.toString('ascii',12,16) === 'IHDR' && original.readUInt32BE(8) === 13, 'Invalid Photoshop PNG');
  const payload = Buffer.concat([Buffer.from('sRGB\0\0'),deflateSync(profile)]);
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write('iCCP',4);
  payload.copy(chunk,8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4);
  await writeFile(pngPath, Buffer.concat([original.subarray(0,33),chunk,original.subarray(33)]));
}
function controls(recipe) {
  required(recipe?.version === '0.1' && object(recipe.global), 'Expected version 0.1 finishing recipe with global controls');
  required(Object.keys(recipe.global).every(key => key === 'saturation'), 'Unsupported global adjustment');
  for (const name of ['detail','hsl','local']) {
    required(recipe[name] == null || (typeof recipe[name] === 'object' && Object.keys(recipe[name]).length === 0),
      'Unsupported adjustment group: ' + name);
  }
  const percent = recipe.global.saturation === undefined ? 0 : recipe.global.saturation;
  required(Number.isFinite(percent) && Math.abs(percent) <= 100, 'Saturation must be a percentage from -100 to 100');
  const points = recipe.toneCurve === undefined ? [[0,0],[1,1]] : recipe.toneCurve;
  required(Array.isArray(points) && points.length >= 2 && points.length <= 16, 'Expected 2–16 tone-curve points');
  const curve = points.map(point => {
    required(Array.isArray(point) && point.length === 2 && point.every(v => Number.isFinite(v) && v >= 0 && v <= 1),
      'Tone-curve coordinates must be normalized numbers');
    return point.map(v => Math.round(v * 255));
  });
  required(points[0][0] === 0 && points.at(-1)[0] === 1 &&
    curve.every(([x], i) => i === 0 || curve[i-1][0] < x), 'Curve inputs must remain ordered and distinct in 8 bits');
  return {curve, saturation:Math.round(percent)};
}
function prepareJobs(data, dir) {
  const jobs = Array.isArray(data) ? data : (data?.jobs ?? [data]);
  required(Array.isArray(jobs) && jobs.length > 0, 'Expected one or more jobs');
  const inputs = new Set(), outputs = new Set();
  const result = jobs.map(row => {
    required(object(row), 'Expected a job object');
    const job = {...row};
    for (const key of ['recipe','source','psd','preview','receipt']) {
      required(typeof row[key] === 'string' && row[key].trim(), 'Missing path: ' + key);
      job[key] = resolve(dir, row[key]);
    }
    for (const key of ['source','recipe']) inputs.add(job[key].toLowerCase());
    required(/\.(png|jpe?g)$/i.test(job.source), 'Source must be a PNG or JPEG');
    for (const [key, ext] of [['psd','.psd'],['preview','.png'],['receipt','.json']]) {
      const path = job[key].toLowerCase();
      required(extname(path) === ext && !outputs.has(path), 'Invalid or repeated destination: ' + job[key]);
      outputs.add(path);
    }
    return job;
  });
  required([...outputs].every(path => !inputs.has(path)), 'Output path overlaps an input');
  return result;
}
function render(job) {
  // Only the validated object literal is interpolated. All program text comes from render.jsx.
  const literal = JSON.stringify(job).replace(/[\u2028\u2029]/g, ch => ch === '\u2028' ? '\\u2028' : '\\u2029');
  const program = '(function(){var PHOTO_STAR_JOB=' + literal + '; return (' + renderer.trim() + ');})()';
  const run = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-STA','-File',bridge],
    {input:program, encoding:'utf8', windowsHide:true, timeout:180000});
  if (run.error?.code === 'ETIMEDOUT' || run.signal || (run.status === null && !run.error) || (run.status !== null && run.status > 1)) {
    const error = new Error('Photoshop dispatch outcome is unknown. Its helper stopped before replying. Photoshop may still be rendering.');
    error.unknownDispatch = true;
    throw error;
  }
  if (run.error) throw run.error;
  required(run.status === 0, 'Photoshop failed: ' + (run.stderr || run.stdout).trim());
  const match = /^(\d+(?:\.\d+)+)\|(\d+)\|(\d+)\|([^|]+)\|([^|]+)\|([^|]+)$/.exec(run.stdout.trim());
  required(match, 'Unexpected Photoshop response: ' + run.stdout);
  return {photoshopVersion:match[1], dimensions:[Number(match[2]),Number(match[3])],
    color:{inputTag:job.inputTag,openedProfile:decodeURIComponent(match[4]),operation:match[5],
      outputProfile:'sRGB IEC61966-2.1',previewOpenedProfile:decodeURIComponent(match[6])}};
}
function layersFor(settings) {
  const layers = [{name:'Tone Curve',kind:'curves',blend:'luminosity',points8bit:settings.curve}];
  if (settings.saturation) layers.push({name:'Saturation',kind:'hueSaturation',blend:'normal',masterSaturation:settings.saturation});
  return layers;
}
async function outputSize(path, png) {
  const handle = await open(path,'r');
  try {
    const header = Buffer.alloc(26);
    required((await handle.read(header,0,26,0)).bytesRead === 26, 'Truncated native output');
    if (png) {
      required(header.toString('ascii',12,16) === 'IHDR', 'Invalid native PNG header');
      return [header.readUInt32BE(16),header.readUInt32BE(20)];
    }
    required(header.toString('ascii',0,4) === '8BPS', 'Invalid native PSD header');
    return [header.readUInt32BE(18),header.readUInt32BE(14)];
  } finally { await handle.close(); }
}
async function processJob(job) {
  const recipeBytes = await readFile(job.recipe), recipe = json(recipeBytes);
  const settings = controls(recipe);
  const [sourceHash, recipeHash] = [await fileHash(job.source), digest(recipeBytes)];
  const sourceDigests = [job.sourceSha256, recipe.measurement?.source?.sha256, recipe.sourceSha256].filter(v => v !== undefined);
  required(sourceDigests.length, 'Missing expected source SHA-256');
  for (const expected of sourceDigests) {
    required(typeof expected === 'string' && expected.toLowerCase() === sourceHash, 'Source digest mismatch: ' + basename(job.source));
  }
  if (job.recipeSha256 !== undefined) {
    required(typeof job.recipeSha256 === 'string' && job.recipeSha256.toLowerCase() === recipeHash, 'Recipe digest mismatch');
  }
  const destinations = [job.psd, job.preview, job.receipt];
  const pending = job.receipt + '.pending.json';
  required(!await exists(pending), 'Photoshop dispatch is pending or has unknown outcome. Inspect ' + pending + ' before retrying.');
  const inputTag = await inputProfile(job.source);
  const adjustmentLayers = layersFor(settings);
  if ((await Promise.all(destinations.map(exists))).some(Boolean)) {
    const prior = json(await readFile(job.receipt));
    const color = prior.color;
    required(prior.adapterVersion === 1 && prior.backend === 'photoshop-com' && prior.verifiedByReopen === true &&
      typeof prior.photoshopVersion === 'string' && /^\d+(?:\.\d+)+$/.test(prior.photoshopVersion) &&
      color?.outputProfile === 'sRGB IEC61966-2.1' && color.inputTag === inputTag && typeof color.openedProfile === 'string' && color.openedProfile.length > 0 &&
      color.operation === (inputTag !== 'embedded-icc' ? 'assign-srgb' : color.openedProfile === color.outputProfile ? 'retain-srgb' : 'convert-opened-profile-to-srgb') &&
      color.previewTag !== 'untagged' && color.previewTag === await inputProfile(job.preview) &&
      (color.previewProfileSource === 'reopened-PSD-ICC' ? color.previewTag === 'embedded-icc' :
        color.previewProfileSource === 'native-PNG' && (color.previewTag !== 'embedded-icc' || color.previewOpenedProfile === color.outputProfile)) &&
      Array.isArray(prior.dimensions) && prior.dimensions.length === 2 && prior.dimensions.every(v => Number.isInteger(v) && v > 0) &&
      isDeepStrictEqual(prior.dimensions,await outputSize(job.preview,true)) && isDeepStrictEqual(prior.dimensions,await outputSize(job.psd,false)) &&
      isDeepStrictEqual(prior.adjustmentLayers,adjustmentLayers) && prior.sourceSha256 === sourceHash && prior.recipeSha256 === recipeHash &&
      prior.psdSha256 === await fileHash(job.psd) && prior.previewSha256 === await fileHash(job.preview),
      'Existing outputs differ from this job: ' + job.receipt);
    return prior;
  }
  await Promise.all([...new Set(destinations.map(p => dirname(p)))].map(p => mkdir(p, {recursive:true})));
  const token = randomUUID();
  const staged = destinations.map(path => resolve(dirname(path), '.photostar-' + token + extname(path)));
  const published = [];
  let unknown = false;
  await writeFile(pending, JSON.stringify({sourceSha256:sourceHash,recipeSha256:recipeHash,staged,destinations},null,2) + '\n', {flag:'wx'});
  try {
    const host = render({source:job.source,inputTag,psd:staged[0],preview:staged[1],...settings});
    host.color.previewTag = await inputProfile(staged[1]);
    if (host.color.previewTag === 'untagged') {
      await embedPsdProfile(staged[0], staged[1]);
      host.color.previewTag = await inputProfile(staged[1]);
      required(host.color.previewTag === 'embedded-icc', 'Could not tag native composite with its PSD profile');
      host.color.previewProfileSource = 'reopened-PSD-ICC';
    } else {
      host.color.previewProfileSource = 'native-PNG';
      required(host.color.previewTag !== 'embedded-icc' || host.color.previewOpenedProfile === host.color.outputProfile,
        'Embedded native PNG profile differs from the reopened sRGB PSD');
    }
    const measured = recipe.measurement?.source;
    if (measured && ('width' in measured || 'height' in measured)) {
      required(host.dimensions[0] === measured.width && host.dimensions[1] === measured.height,
        'Photoshop dimensions differ from recipe source measurement');
    }
    required(sourceHash === await fileHash(job.source) && recipeHash === await fileHash(job.recipe),
      'Input changed during Photoshop processing');
    const [psdSha256,previewSha256] = await Promise.all(staged.slice(0,2).map(fileHash));
    const receipt = {adapterVersion:1,backend:'photoshop-com',...host,sourceSha256:sourceHash,recipeSha256:recipeHash,
      psdSha256,previewSha256,adjustmentLayers,verifiedByReopen:true};
    await writeFile(staged[2], JSON.stringify(receipt,null,2) + '\n', {flag:'wx'});
    for (let i = 0; i < destinations.length; i++) {
      // A link publishes a complete file without replacing another invocation's output.
      await link(staged[i],destinations[i]);
      published.push(destinations[i]);
    }
    return receipt;
  } catch (error) {
    if (error.unknownDispatch) {
      unknown = true;
      error.message += ' Staging and receipt marker retained at ' + pending;
      throw error;
    }
    await Promise.all(published.map(path => unlink(path)));
    throw error;
  } finally {
    if (!unknown) {
      await Promise.all(staged.map(path => unlink(path).catch(e => { if (e.code !== 'ENOENT') throw e; })));
      await unlink(pending);
    }
  }
}
export async function applyPhotoshopJobs(jobs, directory = process.cwd()) {
  required(process.platform === 'win32', 'Photoshop COM requires Windows');
  const receipts = [];
  for (const job of prepareJobs(jobs,directory)) receipts.push(await processJob(job));
  return receipts;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [flag, path, ...extra] = process.argv.slice(2);
    required(flag === '--jobs' && path && !extra.length,
      'Usage on Windows: node tools/photoshop-finishing/apply.mjs --jobs <manifest.json>');
    const receipts = await applyPhotoshopJobs(json(await readFile(path)), dirname(resolve(path)));
    console.log(JSON.stringify({receipts}));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
