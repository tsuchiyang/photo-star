import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

export function portraitGraph({image, names, regions, seed, prefix}) {
  const graph = {};
  const add = (type, inputs) => {
    const id = String(Object.keys(graph).length + 1);
    graph[id] = {class_type:type, inputs};
    return [id,0];
  };
  const source = add('LoadImage', {image});
  const upscaler = add('UpscaleModelLoader', {model_name:names.upscaler});
  const base = add('ImageUpscaleWithModel', {upscale_model:upscaler, image:source});
  const save = (pixels, name) => add('SaveImage', {images:pixels, filename_prefix:prefix+'/'+name})[0];
  const outputs = {base:save(base,'base')};
  if (!regions.length) return {graph,outputs};
  const model = add('CheckpointLoaderSimple', {ckpt_name:names.checkpoint});
  const clip = [model[0],1], vae = [model[0],2];
  const encode = (encoder,text) => add('CLIPTextEncode',{clip:encoder,text});
  for (const region of regions) {
    const [x,y,width,height] = region.box;
    const piece = add('ImageCrop',{image:base,x,y,width,height});
    const working = add('ImageScale',{image:piece,upscale_method:'lanczos',width:region.work[0],height:region.work[1],crop:'disabled'});
    const latent = add('VAEEncode',{pixels:working,vae});
    const adjusted = add('LoraLoader',{model,clip,lora_name:names[region.role],strength_model:region.weight,strength_clip:region.weight});
    // Both samples start from the same latent and noise. The only difference is the adapter.
    for (const [label,unet,encoder] of [['control',model,clip],['on',adjusted,[adjusted[0],1]]]) {
      const sampled = add('KSampler',{model:unet,seed,steps:region.steps,cfg:4,sampler_name:'dpmpp_2m',
        scheduler:'karras',positive:encode(encoder,region.positive),negative:encode(encoder,region.negative),latent_image:latent,denoise:region.denoise});
      outputs[region.role+'-'+label] = save(add('VAEDecode',{samples:sampled,vae}),region.role+'-'+label);
    }
  }
  return {graph,outputs};
}

export function localComfy(url='http://127.0.0.1:8188') {
  const origin = new URL(url);
  if (origin.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(origin.hostname) ||
      origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Portrait super-resolution uses a local ComfyUI HTTP origin');
  }
  async function request(route,options={}) {
    let reply;
    try { reply = await fetch(new URL(route,origin),{...options,redirect:'error',signal:AbortSignal.timeout(60000)}); }
    catch(e) { throw new Error('Local ComfyUI request failed for '+route.split('?')[0]+': '+e.message,{cause:e}); }
    if (!reply.ok) throw Object.assign(new Error('ComfyUI '+reply.status+' '+(await reply.text()).slice(0,1500)),{status:reply.status});
    return reply;
  }
  return {
    origin:origin.origin,
    async models(required) {
      const roots = await (await request('/experiment/models')).json();
      const matched = {};
      for (const [key,folder,spec] of required) {
        const spaces = roots.find(row=>row.name===folder)?.folders ?? [];
        const files = await (await request('/models/'+folder)).json();
        const name = files.find(path=>path.replaceAll('\\','/')===spec.name);
        if (!name) throw new Error('The live ComfyUI model list is missing '+spec.name);
        let resolved;
        for (const dir of spaces) {
          const path = join(dir,name);
          try { if ((await stat(path)).isFile()) {resolved=path;break;} }
          catch(e) { if(e.code!=='ENOENT')throw e; }
        }
        if (!resolved) throw new Error('Cannot resolve local model '+name);
        const hash=createHash('sha256');
        for await (const buf of createReadStream(resolved)) hash.update(buf);
        if (hash.digest('hex')!==spec.sha256) throw new Error('Unexpected model digest for '+name);
        matched[key]=name;
      }
      return matched;
    },
    async upload(bytes,sha) {
      const form = new FormData();
      form.append('image',new Blob([bytes],{type:'image/png'}),sha+'.png');
      form.append('subfolder','photostar-sr');
      const saved = await (await request('/upload/image',{method:'POST',body:form})).json();
      if (saved.type!=='input' || saved.subfolder!=='photostar-sr' || /[\\/]/.test(saved.name)) throw new Error('Unexpected ComfyUI input receipt');
      return saved.subfolder+'/'+saved.name;
    },
    async submit(graph,id) {
      const result=await (await request('/prompt',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({prompt_id:id,client_id:id,prompt:graph})})).json();
      if(result.prompt_id!==id) throw new Error('ComfyUI did not acknowledge the submitted prompt ID');
    },
    async wait(id) {
      const until=Date.now()+45*60*1000;
      let misses=0;
      while (Date.now()<until) {
        const record=(await (await request('/history/'+id)).json())[id];
        if (record) {
          if(record.status?.status_str!=='success' || !record.status.completed) {
            const detail=record.status?.messages?.find(([kind])=>kind==='execution_error')?.[1];
            throw new Error('ComfyUI job '+id+' failed: '+(detail?.exception_message ?? record.status?.status_str));
          }
          return record.outputs;
        }
        if (++misses>=4) {
          const queue=await (await request('/queue')).json();
          const known=[...(queue.queue_running??[]),...(queue.queue_pending??[])].some(item=>item[1]===id);
          if(!known && !(await (await request('/history/'+id)).json())[id]) {
            throw new Error('Local ComfyUI has no queued job or history for '+id+'. The ticket is retained; use a new outputDir for a fresh run.');
          }
          misses=0;
        }
        await sleep(1200);
      }
      throw new Error('ComfyUI job is still pending: '+id);
    },
    async pixels(history,id) {
      const images=history[id]?.images;
      if(images?.length!==1 || images[0].type!=='output') throw new Error('Missing saved pixels for ComfyUI node '+id);
      const {filename,subfolder,type}=images[0];
      return Buffer.from(await (await request('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
    }
  };
}
