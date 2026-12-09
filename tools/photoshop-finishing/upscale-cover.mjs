import {mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createCanvas} from '@napi-rs/canvas';
import {initializeCanvas,readPsd} from 'ag-psd';
import {sha256,readDocument} from '../../lib/photostar/skill/sources.mjs';
import {raster} from '../../lib/photostar/skill/upscale-texture.mjs';
import {inPhotoshop} from './magazine-layout.mjs';

const sourceProgram = new URL('./upscale-cover.jsx',import.meta.url);
initializeCanvas(createCanvas);
const hashPixels=canvas=>sha256(canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data);
function basePixels(bytes,size) {
  const doc=readPsd(bytes,{useImageData:true,skipCompositeImageData:true,skipThumbnail:true,skipLinkedFilesData:true});
  const base=doc.children?.[0];
  if(doc.width!==size[0]||doc.height!==size[1]||base?.left!==0||base.top!==0||
      base.imageData?.width!==doc.width||base.imageData.height!==doc.height||base.children)throw new Error('Cover needs a full-size bottom photo layer');
  return sha256(base.imageData.data);
}
export async function finishUpscaledCover(result,source,coverFile) {
  if(process.platform!=='win32')throw new Error('A live Windows Photoshop is required for the layered cover');
  const directory=join(result.directory,'photoshop'),cover=resolve(coverFile);
  const [input,original]=await Promise.all([readFile(cover),readFile(source)]);
  const coverSha256=sha256(input);
  if(sha256(original)!==result.sourceSha256 || basePixels(input,result.sourceSize)!==hashPixels(await raster(original))) {
    throw new Error('The original PSD photo does not match the reviewed source');
  }
  const files={psd:join(directory,'cover-2x.psd'),jpg:join(directory,'cover-2x.jpg'),receipt:join(directory,'receipt.json')};
  const existing=async()=>{
    const r=await readDocument(files.receipt);
    if(!r.verifiedByReopen || !r.photoCompositeVerified || r.upscaleKey!==result.key || r.coverSha256!==coverSha256||
        r.psdSha256!==sha256(await readFile(files.psd))||r.jpgSha256!==sha256(await readFile(files.jpg)))throw new Error('This directory contains a different or edited cover');
    return {...r,files};
  };
  try{return await existing();}catch(e){if(e.code!=='ENOENT')throw e;}
  await mkdir(result.directory,{recursive:true});
  const draft=await mkdtemp(join(result.directory,'.cover-'));
  const job={cover,base:join(result.directory,'base.png'),layers:result.layers.map(l=>({...l,path:join(result.directory,l.file)})),
    size:result.size,psd:join(draft,'cover-2x.psd'),jpg:join(draft,'cover-2x.jpg'),proof:join(draft,'photo-check.png')};
  let unknown=false;
  try {
    const script='(function(){var PHOTO_STAR_UPSCALE='+JSON.stringify(job)+';return ('+(await readFile(sourceProgram,'utf8')).trim()+');})()';
    const photoshopVersion=await inPhotoshop(script);
    const [native,jpeg,proof,photo,base]=await Promise.all([readFile(job.psd),readFile(job.jpg),readFile(job.proof),
      readFile(join(result.directory,result.photograph)),readFile(job.base)]);
    if(basePixels(native,result.size)!==hashPixels(await raster(base)) || hashPixels(await raster(proof))!==hashPixels(await raster(photo))) {
      throw new Error('The reopened native Photoshop photo stack differs from the 2x pixels');
    }
    const receipt={backend:'photoshop-com',photoshopVersion,verifiedByReopen:true,photoCompositeVerified:true,
      coverSha256,upscaleKey:result.key,psdSha256:sha256(native),jpgSha256:sha256(jpeg),size:result.size};
    await rm(job.proof);
    await writeFile(join(draft,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');
    try{await rename(draft,directory);}catch(e){if(!['EEXIST','ENOTEMPTY','EPERM'].includes(e.code))throw e;return await existing();}
    return {...receipt,files};
  }catch(e){unknown=Boolean(e.unknownDispatch);if(unknown)e.message+=' '+draft;throw e;}
  finally{if(!unknown)await rm(draft,{recursive:true,force:true});}
}
