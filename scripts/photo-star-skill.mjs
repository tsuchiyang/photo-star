#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  applyPrepared, collectPrepared, dispatchPrepared, dispatchRetry, editorialPrepared, finishPrepared,
  prepareRetry, prepareSkillRun, reviewPrepared, upscalePrepared, writeBlindContactSheet,
} from '#photo-star-skill';

const usage = 'photo-star prepare|dispatch|collect|review|prepare-retry|retry|contact-sheet|finish|apply|editorial|upscale INPUT.json|-';
async function main([action,file,...extra]) {
  if (action === '--help' || !action) return console.log(usage);
  if (!file || extra.length) throw new Error(usage);
  const base = file === '-' ? process.cwd() : dirname(resolve(file));
  const raw = file === '-' ? readFileSync(0,'utf8') : await readFile(file,'utf8');
  const input = JSON.parse(raw.replace(/^\uFEFF/,''));
  for (const key of ['runDir','outputsRoot','contextFile','outputDir','layoutFile','recipeFile','coverFile','baseDir','sheetPath','mapPath','nativePath']) {
    if (typeof input[key] === 'string' && input[key].trim()) input[key] = resolve(base,input[key]);
  }
  if (typeof input.observation?.nativePath === 'string' && input.observation.nativePath.trim()) {
    input.observation.nativePath = resolve(base,input.observation.nativePath);
  }
  const {runDir,...observation} = input;
  let result;
  switch (action) {
    case 'prepare': result = await prepareSkillRun({...input,outputsRoot:input.outputsRoot ?? resolve(base,'outputs')}); break;
    case 'dispatch': result = await dispatchPrepared(runDir); break;
    case 'collect': result = await collectPrepared(runDir,observation.observation ?? observation); break;
    case 'review': result = await reviewPrepared(runDir,observation); break;
    case 'prepare-retry': result = await prepareRetry(runDir); break;
    case 'retry': result = await dispatchRetry(runDir); break;
    case 'contact-sheet': result = await writeBlindContactSheet(input.session,{...input,baseDir:input.baseDir ?? base}); break;
    case 'finish': result = await finishPrepared(runDir,observation); break;
    case 'apply': result = await applyPrepared(runDir,observation); break;
    case 'editorial': result = await editorialPrepared(runDir,observation); break;
    case 'upscale': result = await upscalePrepared(runDir,observation); break;
    default: throw new Error(usage);
  }
  console.log(JSON.stringify(result,null,2));
}
main(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
