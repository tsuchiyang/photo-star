import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { applyPhotoshopJobs, embedPsdProfile, inputProfile } from './apply.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
function chunk(type, payload) {
  const b = Buffer.alloc(payload.length + 12);
  b.writeUInt32BE(payload.length);
  b.write(type,4);
  payload.copy(b,8);
  b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
  return b;
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'photostar-profile-test-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1,0); ihdr.writeUInt32BE(1,4);
  ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),
    chunk('IDAT',deflateSync(Buffer.from([0,30,90,60]))),chunk('IEND',Buffer.alloc(0))]);
  // Container-only PSD and ICC fixture. This test never invokes Photoshop.
  const profile = Buffer.alloc(128);
  profile.writeUInt32BE(profile.length); profile.write('acsp',36);
  const header = Buffer.alloc(34);
  header.write('8BPS'); header.writeUInt16BE(1,4); header.writeUInt16BE(3,12);
  header.writeUInt32BE(1,14); header.writeUInt32BE(1,18);
  header.writeUInt16BE(8,22); header.writeUInt16BE(3,24);
  header.writeUInt32BE(12 + profile.length,30);
  const resource = Buffer.alloc(12);
  resource.write('8BIM'); resource.writeUInt16BE(1039,4); resource.writeUInt32BE(profile.length,8);
  const psd = Buffer.concat([header,resource,profile]);
  const job = Object.fromEntries(Object.entries({source:'source.png',recipe:'recipe.json',preview:'out.png',
    psd:'out.psd',receipt:'receipt.json'}).map(([k,p]) => [k,join(dir,p)]));
  const recipe = JSON.stringify({version:'0.1',sourceSha256:sha(png),global:{saturation:12.3}});
  await Promise.all([writeFile(job.source,png),writeFile(job.preview,png),writeFile(job.psd,psd),writeFile(job.recipe,recipe)]);
  return {dir,job,png,psd,profile,recipe};
}

test('tags the native composite with the PSD profile without changing original PNG chunks',async t => {
  const {job,png,profile} = await fixture(t);
  assert.equal(await inputProfile(job.source),'untagged');
  await embedPsdProfile(job.psd,job.preview);
  assert.equal(await inputProfile(job.preview),'embedded-icc');
  const tagged = await readFile(job.preview);
  const size = tagged.readUInt32BE(33), end = 33 + 12 + size;
  assert.deepEqual(Buffer.concat([tagged.subarray(0,33),tagged.subarray(end)]),png);
  const payload = tagged.subarray(41,end-4);
  assert.equal(crc32(tagged.subarray(37,end-4)),tagged.readUInt32BE(end-4));
  assert.deepEqual(inflateSync(payload.subarray(payload.indexOf(0)+2)),profile);
});

test('resume verifies native evidence and rejects pending or altered receipts without dispatching',
  {skip:process.platform !== 'win32'}, async t => {
    const {job,png,psd,recipe} = await fixture(t);
    await embedPsdProfile(job.psd,job.preview);
    const receipt = {adapterVersion:1,backend:'photoshop-com',photoshopVersion:'23.4.1',verifiedByReopen:true,
      dimensions:[1,1],sourceSha256:sha(png),recipeSha256:sha(recipe),psdSha256:sha(psd),
      previewSha256:sha(await readFile(job.preview)),
      color:{inputTag:'untagged',openedProfile:'none',operation:'assign-srgb',outputProfile:'sRGB IEC61966-2.1',
        previewTag:'embedded-icc',previewOpenedProfile:'none',previewProfileSource:'reopened-PSD-ICC'},
      adjustmentLayers:[{name:'Tone Curve',kind:'curves',blend:'luminosity',points8bit:[[0,0],[255,255]]},
        {name:'Saturation',kind:'hueSaturation',blend:'normal',masterSaturation:12}]};
    await writeFile(job.receipt,JSON.stringify(receipt));
    assert.deepEqual(await applyPhotoshopJobs([job]),[receipt]);
    for (const difference of [{backend:'local'}, {photoshopVersion:'unknown'}, {verifiedByReopen:false}, {dimensions:[1,2]},
      {color:{...receipt.color,operation:'retain-srgb'}}, {previewSha256:'0'.repeat(64)}, {psdSha256:'0'.repeat(64)},
      {adjustmentLayers:[]}, {adjustmentLayers:receipt.adjustmentLayers.toReversed()},
      {adjustmentLayers:[receipt.adjustmentLayers[0],{...receipt.adjustmentLayers[1],masterSaturation:13}]}]) {
      await writeFile(job.receipt,JSON.stringify({...receipt,...difference}));
      await assert.rejects(applyPhotoshopJobs([job]),/Existing outputs differ/);
    }
    await writeFile(job.receipt + '.pending.json','retained');
    await assert.rejects(applyPhotoshopJobs([job]),/unknown outcome/);
    assert.equal(await readFile(job.receipt + '.pending.json','utf8'),'retained');
  });

test('bounded helper timeout retains owned staging and prevents a second dispatch',
  {skip:process.platform !== 'win32'}, async t => {
    const {job} = await fixture(t);
    await Promise.all([job.psd,job.preview].map(p => rm(p)));
    let calls = 0;
    const mock = t.mock.method(childProcess,'spawnSync',(_exe,_args,options) => {
      calls++;
      assert.equal(options.timeout,180000);
      const native = JSON.parse(/var PHOTO_STAR_JOB=(.*?); return /.exec(options.input)[1]);
      writeFileSync(native.psd,'in flight');
      return {status:null,signal:'SIGTERM',error:Object.assign(new Error(),{code:'ETIMEDOUT'})};
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyPhotoshopJobs([job]),/outcome is unknown/);
      const pending = JSON.parse(await readFile(job.receipt + '.pending.json','utf8'));
      assert.equal(await readFile(pending.staged[0],'utf8'),'in flight');
      await assert.rejects(applyPhotoshopJobs([job]),/unknown outcome/);
      assert.equal(calls,1);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
