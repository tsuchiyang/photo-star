import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseIntent } from './intent.mjs';
import { normalizeRequest } from './request.mjs';
import { outputLayout } from './result.mjs';
import { compileReferencePack } from './compiler.mjs';
import { retrieveReferences } from './retrieval.mjs';
import { loadSkillSources, readDocument, readSkillContext, resolveProjectAssets, sha256 } from './sources.mjs';

export { normalizeRequest, outputLayout };

export async function writeJson(path, value) {
  await writeFile(path,JSON.stringify(value,null,2)+'\n','utf8');
}

function sameJob(job, key) {
  if (job.key !== key) throw new Error('This request ID already has a different brief, context or method');
  return job;
}

async function existingJob(root, key) {
  try { return sameJob(await readDocument(join(root,'job.json')),key); }
  catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
}

function protocolKey(protocol) {
  if (protocol !== 'product') throw new TypeError('Unknown review protocol');
  return {};
}

async function prepareShot(id,root,request,contextFile,method,context,sources,protocol) {
  const layout=outputLayout(id,root);
  const contextDigest=context.contextDigest;
  const key=sha256(JSON.stringify({request,contextFile,contextDigest,method,...protocolKey(protocol)}));
  const prior=await existingJob(layout.root,key);
  if (prior) return prior;
  const project=await resolveProjectAssets(request,context);
  const intent=parseIntent(request);
  const limit=Math.min(request.maxReferences,3-project.assets.length);
  const distinct=sources.filter(source=>!project.assets.some(a=>a.sha256===source.sha256));
  const retrieval=await retrieveReferences(intent,distinct,limit);
  const pack=compileReferencePack(request,project,retrieval);
  const status=request.requireReference && !retrieval.selected.length ? 'no_eligible_photo_reference' : 'prepared';
  const job={requestId:id,key,runDir:layout.root,contextFile,contextDigest,method,protocol,status};
  await mkdir(root,{recursive:true});
  const temp=await mkdtemp(join(root,'.prepare-'));
  try {
    for (const [name,value] of Object.entries({'job.json':job,'request.json':request,'intent.json':intent,
      'retrieval.json':retrieval,'reference-pack.json':pack,'render-request.json':pack.hostArgs})) {
      await writeJson(join(temp,name),value);
    }
    await mkdir(join(temp,'raw'));
    await writeFile(join(temp,'report.md'),'# '+id+'\n\n'+(status==='prepared'?'已编译，等待真实 Image 返回原片。':'本次检索未找到有可用拍摄证据的获准原图。')+'\n');
    try {await rename(temp,layout.root);}
    catch (error) { const winner=await existingJob(layout.root,key); if (winner) return winner; throw error; }
  } finally {await rm(temp,{recursive:true,force:true});}
  return job;
}

export async function prepareSkillRun({requestId,request:raw,outputsRoot='outputs',contextFile,method='core',protocol='product'}) {
  if (method !== 'core') throw new Error('Unknown Skill method');
  const protocolIdentity=protocolKey(protocol);
  if (raw?.protocol!==undefined && raw.protocol!==protocol) throw new TypeError('Set the protocol in the preparation options');
  const request=normalizeRequest(raw), root=resolve(outputsRoot), contextPath=contextFile ? resolve(contextFile) : null;
  const context=await readSkillContext(contextPath);
  const sources=await loadSkillSources(context);
  if (request.outputCount===1) return prepareShot(requestId,root,request,contextPath,method,context,sources,protocol);
  const parent=outputLayout(requestId,root).root;
  const key=sha256(JSON.stringify({request,contextPath,contextDigest:context.contextDigest,method,...protocolIdentity}));
  await mkdir(parent,{recursive:true});
  const manifest=join(parent,'series.json'), series={requestId,key,request,contextFile:contextPath,method,protocol};
  try {await writeFile(manifest,JSON.stringify(series,null,2)+'\n',{flag:'wx'});}
  catch(e){if(e.code!=='EEXIST')throw e;sameJob(await readDocument(manifest),key);}
  const shots=[];
  for(let i=1;i<=request.outputCount;i++) {
    const shot=await prepareShot('shot-'+String(i).padStart(2,'0'),parent,{...request,outputCount:1},contextPath,method,context,sources,protocol);
    shots.push(shot);
  }
  return {...series,runDir:parent,shots};
}

export async function readPrepared(runDir) {
  const root=resolve(runDir);
  const [job,request,intent,retrieval,pack]=await Promise.all(
    ['job','request','intent','retrieval','reference-pack'].map(name=>readDocument(join(root,name+'.json'))));
  const layout=outputLayout(basename(root),dirname(root));
  if (job.requestId!==basename(root) || job.runDir!==root ||
      job.key!==sha256(JSON.stringify({request,contextFile:job.contextFile,contextDigest:job.contextDigest,method:job.method,...protocolKey(job.protocol??'product')}))) throw new Error('The saved request differs from its run');
  const args=JSON.parse(await readFile(layout.renderRequest,'utf8'));
  if (JSON.stringify(pack.hostArgs)!==JSON.stringify(args)) throw new Error('Saved Image arguments differ from the compiled pack');
  return {layout,job,request,intent,retrieval,pack};
}
