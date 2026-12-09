import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { upscalePrepared } from '#photo-star-skill';
import { runDemo } from '../../../examples/offline-demo.mjs';
import { syntheticPng } from '../../../examples/synthetic-image.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('normal 2x entry verifies caller model hashes, collects a simulated loopback job and reuses the verified output',async t=>{
  const temp=await mkdtemp(join(tmpdir(),'photo-star-sr-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const sample=await runDemo(temp),runDir=join(sample.directory,'runs','paper-study');
  const modelName='fixture.bytes', marker=Buffer.from('ordinary test bytes');
  await writeFile(join(temp,modelName),marker);
  const pixels=syntheticPng(288,360);
  let jobId,outputNode,submissions=0;
  const server=createServer(async(req,res)=>{
    try {
      const {pathname}=new URL(req.url,'http://localhost');
      const body=[];for await(const bytes of req)body.push(bytes);
      const reply=o=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(o));};
      if(pathname==='/experiment/models')return reply([{name:'upscale_models',folders:[temp]}]);
      if(pathname==='/models/upscale_models')return reply([modelName]);
      if(pathname==='/upload/image')return reply({type:'input',subfolder:'photostar-sr',name:'fixture.png'});
      if(pathname==='/prompt'){
        const request=JSON.parse(Buffer.concat(body).toString());
        jobId=request.prompt_id;
        outputNode=Object.entries(request.prompt).find(([,node])=>node.class_type==='SaveImage')[0];
        submissions++;return reply({prompt_id:jobId});
      }
      if(jobId && pathname==='/history/'+jobId)return reply({[jobId]:{status:{status_str:'success',completed:true},
        outputs:{[outputNode]:{images:[{type:'output',filename:'fixture.png',subfolder:''}]}}}});
      if(pathname==='/view'){res.setHeader('content-type','image/png');return res.end(pixels);}
      res.writeHead(404).end();
    } catch (error) {res.writeHead(500).end(error.message);}
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>server.close(ok)));
  const serverUrl='http://127.0.0.1:'+server.address().port;
  const recipeFile=join(temp,'upscale.json');
  const recipe={version:1,sourceSha256:sha(syntheticPng()),regions:{},
    models:{upscaler:{name:modelName,sha256:'0'.repeat(64)}}};
  await writeFile(recipeFile,JSON.stringify(recipe));
  await assert.rejects(upscalePrepared(runDir,{recipeFile,serverUrl}),/model digest/);
  assert.equal(submissions,0);
  recipe.models.upscaler.sha256=sha(marker);await writeFile(recipeFile,JSON.stringify(recipe));
  const output=await upscalePrepared(runDir,{recipeFile,serverUrl});
  assert.deepEqual(output.size,[288,360]);assert.equal(output.files['base.png'],sha(pixels));
  assert.deepEqual(await readFile(join(output.directory,'base.png')),pixels);
  assert.equal((await upscalePrepared(runDir,{recipeFile,serverUrl})).key,output.key);
  assert.equal(submissions,1);
});
