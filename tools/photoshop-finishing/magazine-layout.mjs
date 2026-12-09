import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readPsd} from 'ag-psd';
import {sha256} from '../../lib/photostar/skill/sources.mjs';

const bridge=fileURLToPath(new URL('./bridge.ps1',import.meta.url));
const jsx=new URL('./magazine-layout.jsx',import.meta.url);

export function inPhotoshop(program) {
  return new Promise((ok,fail)=>{
    const proc=spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-File',bridge],{windowsHide:true});
    let output='', error='';
    proc.on('error',fail);
    proc.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
    proc.stderr.setEncoding('utf8').on('data',chunk=>{error+=chunk;});
    proc.stdin.on('error',()=>{});
    const timeout = setTimeout(()=>{
      const error=new Error('Photoshop did not finish within three minutes. Its staged work was retained.');
      error.unknownDispatch=true;
      proc.kill();
      fail(error);
    },180000);
    proc.on('close',code=>{
      clearTimeout(timeout);
      const version=output.trim();
      if (code===0 && /^\d+(?:\.\d+)+$/.test(version)) ok(version);
      else fail(new Error('Photoshop editorial session: '+(error.trim() || version || code)));
    });
    proc.stdin.end(program,'utf8');
  });
}

export async function finishEditorialInPhotoshop(edition) {
  if (process.platform!=='win32') throw new Error('Native editorial finishing requires Windows Photoshop');
  const parent=dirname(edition.files.psd), dest=join(parent,'photoshop');
  const files={psd:join(dest,'edition.psd'),preview:join(dest,'preview.png'),receipt:join(dest,'receipt.json')};
  const existing=async()=>{
    const prior=JSON.parse(await readFile(files.receipt,'utf8'));
    if (prior.sourceSha256!==edition.psdSha256 || !prior.verifiedByReopen ||
        sha256(await readFile(join(dest,'edition.psd')))!==prior.psdSha256 ||
        sha256(await readFile(join(dest,'preview.png')))!==prior.previewSha256) throw new Error('Native editorial outputs changed');
    return {...prior,files};
  };
  try {return await existing();} catch(e){if(e.code!=='ENOENT')throw e;}
  if (sha256(await readFile(edition.files.psd))!==edition.psdSha256) throw new Error('Editorial input changed');
  await mkdir(parent,{recursive:true});
  const stage=await mkdtemp(join(parent,'.photoshop-edition-'));
  let unknown=false;
  try {
    const job={psd:edition.files.psd,native:join(stage,'edition.psd'),preview:join(stage,'preview.png'),
      width:edition.width,height:edition.height,layers:edition.layers};
    const program='(function(){var PHOTO_STAR_JOB='+JSON.stringify(job).replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029')+
      ';return ('+(await readFile(jsx,'utf8')).trim()+');})()';
    const photoshopVersion=await inPhotoshop(program);
    const nativeBytes=await readFile(job.native);
    const baseHash=bytes=>{
      const doc=readPsd(bytes,{useImageData:true,skipThumbnail:true,skipCompositeImageData:true});
      const base=doc.children[0].imageData;
      if (base.width!==edition.width || base.height!==edition.height) throw new Error('Native photograph has different dimensions');
      return sha256(base.data);
    };
    const nativeBaseSha256=baseHash(nativeBytes);
    if (nativeBaseSha256!==baseHash(await readFile(edition.files.psd))) throw new Error('Native Photoshop changed the original layer pixels');
    const result={backend:'photoshop-com',photoshopVersion,verifiedByReopen:true,sourceSha256:edition.psdSha256,
      nativeBaseSha256,psdSha256:sha256(nativeBytes),previewSha256:sha256(await readFile(job.preview))};
    await writeFile(join(stage,'receipt.json'),JSON.stringify(result,null,2)+'\n');
    try {await rename(stage,dest);}
    catch (e) {if (!['EEXIST','ENOTEMPTY','EPERM'].includes(e.code))throw e;return await existing();}
    return {...result,files};
  } catch(e) {
    unknown=Boolean(e.unknownDispatch);
    if(unknown)e.message+=' '+stage;
    throw e;
  } finally {if(!unknown)await rm(stage,{force:true,recursive:true});}
}
