import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite } from './render.mjs';
import { createResult } from './result.mjs';
import { readPrepared } from './run.mjs';
import { readDocument, sha256 } from './sources.mjs';

const program = fileURLToPath(new URL('../../../tools/finishing/grade.py', import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';

export async function selectedExposure(runDir) {
  const { job, layout, intent, pack } = await readPrepared(runDir);
  const resultPath = join(layout.root, 'result.json');
  const result = createResult(await readDocument(resultPath));
  if (result.requestId !== job.requestId || result.status !== 'selected') throw new Error('Finishing requires a selected exposure');
  if (!isDeepStrictEqual(intent, result.intent)) throw new Error('The intent differs from the selected run');
  const selection = await readDocument(layout.selected);
  const receipt = result.render.receipts.find(row => row.attemptId === selection.attemptId);
  if (selection.requestId !== job.requestId || selection.path !== result.selectedCandidate ||
      ![1, 2].includes(receipt?.ordinal) || receipt.status !== 'returned' ||
      receipt.media?.path !== selection.path || receipt.media.sha256 !== selection.candidateSha256 ||
      selection.path !== layout.candidates[receipt.ordinal - 1] ||
      !result.critique.some(r => r.keep && r.attemptId === selection.attemptId && r.candidateSha256 === selection.candidateSha256)) {
    throw new Error('The selection differs from its reviewed Image receipt');
  }
  const ordinal = String(receipt.ordinal).padStart(2, '0');
  const attempts = join(layout.root, 'image-attempts');
  const [permit, originalReceipt] = await Promise.all([
    readDocument(join(attempts, ordinal + '-request.json')), readDocument(join(attempts, ordinal + '-return', 'receipt.json')),
  ]);
  if (!isDeepStrictEqual(originalReceipt, receipt) || permit.attemptId !== selection.attemptId ||
      !isDeepStrictEqual(permit.args, receipt.submittedArgs) ||
      !isDeepStrictEqual(permit.orderedAssets, result.referencePack.orderedAssets) ||
      (receipt.ordinal === 1 && !isDeepStrictEqual(permit.orderedAssets, pack.orderedAssets)) ||
      !isDeepStrictEqual(permit.args.referenced_image_paths ?? [], permit.orderedAssets.map(a => a.path))) {
    throw new Error('Finishing reference pack differs from the selected real Image attempt');
  }
  return { selection, result, resultPath, job, intent, permit };
}

function targetsFor(permit) {
  return permit.orderedAssets.filter(a => a.kind === 'reference' && a.roles.some(role => ['lighting','photo_look'].includes(role)))
    .map(asset => {
      const roles = asset.roles.filter(role => ['lighting','photo_look'].includes(role));
      const cues = asset.observations.filter(note => roles.includes(note.role));
      if (!roles.every(role=>cues.some(note=>note.role===role && note.sourceSha256===asset.sha256))) throw new Error('Finishing reference lacks a matching observation');
      return {id:asset.assetId, path:asset.path, sha256:asset.sha256, roles, cues};
    });
}

function grade(payload) {
  return new Promise((ok, fail) => {
    const child = execFile(process.env.PHOTOSTAR_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-B', program], {windowsHide:true, timeout:120_000, encoding:'utf8',
      maxBuffer:4*1024*1024, env:{...process.env, PYTHONUTF8:'1'}}, (error, stdout, stderr) => {
      if (error) {
        let message = stderr.trim() || error.message;
        try { message = JSON.parse(stdout).error || message; } catch { /* A Python startup error uses stderr. */ }
        return fail(new Error('Local finishing failed: ' + message));
      }
      try { ok(JSON.parse(stdout)); } catch (cause) { fail(new Error('Invalid finishing engine response', {cause})); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload), 'utf8');
  });
}

function parameterSheet(recipe, {measurement, checks}) {
  const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const points = recipe.toneCurve.map(([x,y]) => Math.round(x * 255) + ' → ' + Math.round(y * 255));
  const saturation = recipe.global.saturation ?? 0;
  const sign = n => n > 0 ? '+' + n : String(n);
  const reference = t => {
    return '<li>' + escape(basename(t.path)) + '　' + t.roles.map(role => (role === 'lighting' ? '光影' : '成像质感') +
      '（本镜原图像素测量）').join('、') + '</li>';
  };
  const targetValues = field => measurement.targets.filter(t => Number.isFinite(t[field])).map(t => t[field].toFixed(3)).join('、') || '—';
  const row = (label, key) => '<tr><th>' + label + '</th><td>' + measurement.source[key].toFixed(3) +
    '</td><td>' + targetValues(key) + '</td><td>' + measurement.after[key].toFixed(3) + '</td></tr>';
  return [
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>显影参数 · ' + escape(recipe.requestId) + '</title>',
    '<style>body{font:16px/1.7 system-ui,sans-serif;color:#282520;background:#faf8f3;max-width:56rem;margin:3rem auto;padding:0 1rem}h1,h2{line-height:1.25}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.45rem;border-bottom:1px solid #ccc}small{overflow-wrap:anywhere}</style><main>',
    '<h1>显影参数 · ' + escape(recipe.requestId) + '</h1><p>' + escape(recipe.brief) + '</p>',
    '<h2>Photoshop 调整层</h2>', checks.noOp ? '<p><b>保留原片。</b>统一到 sRGB 后，显影前后逐像素相同，手动复现时可直接使用原片。</p>' : '',
    '<table><tr><th>调整层</th><th>设置</th></tr>',
    '<tr><td>曲线 · 明度混合模式</td><td>RGB 输入 → 输出（0–255）<br>' + points.join('　') + '</td></tr>',
    '<tr><td>色相／饱和度 · 全图</td><td>饱和度 ' + sign(Math.round(saturation)) + '，色相 0，明度 0</td></tr></table>',
    '<p>饱和度有变化时，在原片上方加色相／饱和度层，再把曲线放在最上面。两层都可以单独开关。</p>',
    '<h2>参数依据</h2><table><tr><th>画面测量</th><th>原片</th><th>参考</th><th>本地显影</th></tr>',
    row('线性亮度跨度 P90−P10','lumaSpread'), row('饱和度中位数','saturationP50'), '</table>',
    '<p>数值范围 0–1。局部光影与背景都会影响全图统计。Photoshop 的曲线插值、混合和饱和度运算与本地预览略有差异。</p>',
    '<h2>本镜参考</h2>', recipe.targetSources.length ? '<ul>' + recipe.targetSources.map(reference).join('') + '</ul>' : '<p>本镜没有获分配光影或成像质感的参考。</p>',
    '<small>原片 SHA-256　' + recipe.sourceSha256 + '</small></main></html>', '',
  ].join('\n');
}

// Exclusive file publication lets a retry complete an interrupted set without replacing an existing artifact.
async function publishFile(from, to) {
  try { await link(from, to); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (sha256(await readFile(from)) !== sha256(await readFile(to))) throw new Error('Different finishing artifact already exists at ' + to);
  }
}

/** Finish the saved selection. A separate outputDir makes an explicit follow-up to a historical run read-only. */
export async function finishPrepared(runDir, {outputDir} = {}) {
  const {selection, result, resultPath, job, intent, permit} = await selectedExposure(runDir);
  const dest = resolve(outputDir ?? job.runDir);
  const targets = targetsFor(permit);
  const source = {path:selection.path, sha256:selection.candidateSha256};
  const lookTags = (intent.axes?.photo_look ?? []).filter(tag => !intent.avoid?.photo_look?.includes(tag));
  const paths = {
    recipe: join(dest, 'finishing-recipe.json'), parameters: join(dest, 'parameters.html'),
    preview: join(dest, 'local-preview.png'), evidence: join(dest, 'finishing-result.json'),
  };
  await mkdir(dest, {recursive:true});
  const temp = await mkdtemp(join(dest, '.finishing-'));
  try {
    const tmp = Object.fromEntries(Object.entries(paths).map(([k,p]) => [k, join(temp, basename(p))]));
    const gradeResult = await grade({source, targets, lookTags, previewPath:tmp.preview});
    if (gradeResult.version !== '0.1' || gradeResult.checks?.sameDimensions !== true || !Array.isArray(gradeResult.toneCurve)) {
      throw new Error('The finishing engine did not return a verified v0.1 preview');
    }
    const {global, toneCurve, notes, ...evidence} = gradeResult;
    const recipe = {version:'0.1', requestId:job.requestId, sourceAssetId:'sha256:' + source.sha256, sourceSha256:source.sha256,
      sourcePath:source.path, selectedAttemptId:selection.attemptId, brief:intent.brief, targetLookRefs:targets.map(t => t.id),
      targetSources:targets, lookTags, global, toneCurve, notes, model:evidence.model};
    await Promise.all([writeFile(tmp.recipe, json(recipe)), writeFile(tmp.parameters, parameterSheet(recipe, evidence))]);
    const digest = {};
    for (const key of ['recipe', 'parameters', 'preview']) digest[key] = sha256(await readFile(tmp[key]));
    const record = {requestId:job.requestId, status:'rendered_local_preview', selectedAttemptId:selection.attemptId,
      source, artifacts:paths, sha256:digest, ...evidence};
    await writeFile(tmp.evidence, json(record));
    for (const key of ['recipe', 'parameters', 'preview', 'evidence']) await publishFile(tmp[key], paths[key]);
    if (relative(dest, job.runDir) === '') {
      const current = createResult(await readDocument(resultPath));
      if (current.status !== 'selected' || current.selectedCandidate !== result.selectedCandidate) throw new Error('The selection changed during finishing');
      await atomicWrite(resultPath, json(createResult({...current, finishing:{...current.finishing, recipe:paths.recipe, preview:paths.preview}})));
    }
    return record;
  } finally {
    if (dirname(temp) === dest && basename(temp).startsWith('.finishing-')) await rm(temp, {recursive:true, force:true});
  }
}

/** Apply a selected recipe in the actual Photoshop host, then publish the reopened PSD render. */
export async function applyPrepared(runDir, {outputDir} = {}) {
  if (process.platform !== 'win32') throw new Error('The Photoshop COM adapter requires Windows');
  const grade = await finishPrepared(runDir, {outputDir});
  const dest = resolve(outputDir ?? runDir);
  const finalDir = join(dest, 'final');
  const files = {psd:join(finalDir, 'final.psd'), preview:join(finalDir, 'final.png'), receipt:join(finalDir, 'photoshop-receipt.json')};
  const {applyPhotoshopJobs} = await import('../../../tools/photoshop-finishing/apply.mjs');
  const [receipt] = await applyPhotoshopJobs([{
    ...files, recipe:grade.artifacts.recipe, source:grade.source.path,
    sourceSha256:grade.source.sha256, recipeSha256:grade.sha256.recipe,
  }]);
  if (!receipt.verifiedByReopen || receipt.dimensions[0] !== grade.measurement.source.width ||
      receipt.dimensions[1] !== grade.measurement.source.height) throw new Error('Photoshop did not verify the full-size layered result');
  if (relative(dest, resolve(runDir)) === '') {
    const {result, selection, resultPath} = await selectedExposure(runDir);
    if (selection.attemptId !== grade.selectedAttemptId) throw new Error('The selection changed during Photoshop finishing');
    await atomicWrite(resultPath, json(createResult({...result,finishing:{...result.finishing,final:files.preview}})));
  }
  return {grade, files, receipt};
}
