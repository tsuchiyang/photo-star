import {createCanvas,loadImage} from '@napi-rs/canvas';

export async function raster(bytes) {
  const img=await loadImage(bytes);
  const canvas=createCanvas(img.width,img.height);
  canvas.getContext('2d').drawImage(img,0,0);
  return canvas;
}

function maskBox(mask, source, role) {
  if (mask.width!==source.width || mask.height!==source.height) throw new Error(role+' mask must match the selected original');
  const {width,height}=source;
  const data=mask.getContext('2d').getImageData(0,0,width,height).data;
  let left=width,top=height,right=-1,bottom=-1;
  for(let y=0,i=0;y<height;y++) for(let x=0;x<width;x++,i+=4) {
    if(data[i]!==data[i+1] || data[i]!==data[i+2] || data[i+3]!==255) throw new Error(role+' mask must be opaque grayscale');
    if(!data[i])continue;
    left=Math.min(x,left);top=Math.min(y,top);right=Math.max(x,right);bottom=Math.max(y,bottom);
  }
  if(right<left)throw new Error(role+' mask is empty');
  const pad=Math.max(32,Math.round(Math.max(right-left+1,bottom-top+1)*0.15));
  const x=Math.max(0,left-pad), y=Math.max(0,top-pad);
  return [x*2,y*2,(Math.min(width,right+1+pad)-x)*2,(Math.min(height,bottom+1+pad)-y)*2];
}

export function sourceRegion(mask,source,mix) {
  if(!Number.isFinite(mix)||mix<=0||mix>1)throw new Error('Use a source texture mix between zero and one');
  return {role:'source',box:maskBox(mask,source,'source'),mix};
}

export function portraitRegion(mask, source, role, input, catalog) {
  const adapter=Object.hasOwn(catalog.adapters ?? {}, input.adapter) ? catalog.adapters[input.adapter] : undefined;
  if (!adapter || adapter.role!==role) throw new Error('Incompatible '+role+' adapter');
  const box=maskBox(mask,source,role);
  const factor=Math.min(1,832/Math.max(box[2],box[3]));
  const work=box.slice(2).map(n=>Math.max(64,8*Math.round(n*factor/8)));
  const {weight=adapter.weight,denoise=0.22,mix=0.8,steps=12,description=''}=input;
  if(!Number.isFinite(weight)||weight<=0||weight>2 || !Number.isFinite(denoise)||denoise<=0||denoise>1 ||
      !Number.isFinite(mix)||mix<=0||mix>1 || !Number.isInteger(steps)||steps<1||steps>80 || typeof description!=='string') {
    throw new Error('Invalid '+role+' refinement parameters');
  }
  const positive=[adapter.trigger,'photographic portrait detail in the original light',description.trim()].filter(Boolean).join(', ');
  const negative=role==='skin'?'waxy skin, airbrushing, painted dots, altered features, deep false wrinkles':
    'plastic wig, cables, glowing outlines, painted hair, different hairstyle';
  return {role,adapter:input.adapter,weight,denoise,mix,steps,positive,negative,box,work};
}

function grayDifference(a,b) {
  const diff=new Float32Array(a.length/4);
  for(let p=0,i=0;p<diff.length;p++,i+=4)
    diff[p]=.2126*(a[i]-b[i])+.7152*(a[i+1]-b[i+1])+.0722*(a[i+2]-b[i+2]);
  return diff;
}

// Remove tone and shape changes on a scale larger than the detail being transferred.
function localMean(values,w,h,radius) {
  const stride=w+1, sums=new Float64Array(stride*(h+1));
  for(let y=0;y<h;y++) {
    let row=0;
    for(let x=0;x<w;x++) {row+=values[y*w+x];sums[(y+1)*stride+x+1]=row+sums[y*stride+x+1];}
  }
  const result=new Float32Array(w*h);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const l=Math.max(0,x-radius),r=Math.min(w,x+radius+1),t=Math.max(0,y-radius),b=Math.min(h,y+radius+1);
    result[y*w+x]=(sums[b*stride+r]-sums[t*stride+r]-sums[b*stride+l]+sums[t*stride+l])/((r-l)*(b-t));
  }
  return result;
}
function scaledPixels(source,w,h,sx=0,sy=0,sw=source.width,sh=source.height) {
  const ctx=createCanvas(w,h).getContext('2d');
  ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='low';
  ctx.drawImage(source,sx,sy,sw,sh,0,0,w,h);
  return ctx.getImageData(0,0,w,h).data;
}

function applyDetail(base,composite,mask,spec,delta,radius,limit,protectedMask) {
  const [x,y,w,h]=spec.box;
  const mean=localMean(delta,w,h,radius);
  const matte=scaledPixels(mask,w,h,x/2,y/2,w/2,h/2);
  const keep=protectedMask && scaledPixels(protectedMask,w,h,x/2,y/2,w/2,h/2);
  const baseData=base.getContext('2d').getImageData(x,y,w,h).data;
  const cropped=createCanvas(w,h), ctx=cropped.getContext('2d'), layer=ctx.createImageData(w,h);
  let covered=0,changed=0,maxDelta=0,total=0;
  for(let p=0,i=0;p<delta.length;p++,i+=4) {
    const alpha=matte[i]; if(!alpha || keep?.[i])continue;
    covered++;
    const signed=Math.max(-limit,Math.min(limit,(delta[p]-mean[p])*spec.mix));
    let local=0;
    for(let k=0;k<3;k++){
      const target=Math.max(0,Math.min(255,Math.round(baseData[i+k]+signed*alpha/255)));
      layer.data[i+k]=target;
      local=Math.max(local,Math.abs(target-baseData[i+k]));
    }
    // Bake the soft mask into the delta. Unchanged pixels stay transparent even with 8-bit PSD compositing.
    if(local){layer.data[i+3]=255;changed++;total+=local;maxDelta=Math.max(maxDelta,local);}
  }
  ctx.putImageData(layer,0,0);
  composite.getContext('2d').drawImage(cropped,x,y);
  return {png:cropped.toBuffer('image/png'),metrics:{coveredPixels:covered,changedPixels:changed,maxChannelDelta:maxDelta,
    meanMaskedDelta:covered ? Number((total/covered).toFixed(3)):0}};
}

export function textureLayer(base,composite,mask,control,enabled,spec,protectedMask) {
  const [, ,w,h]=spec.box;
  if (control.width!==spec.work[0] || control.height!==spec.work[1] || enabled.width!==control.width ||
      enabled.height!==control.height) throw new Error('Unexpected dimensions in '+spec.role+' paired renders');
  const delta=grayDifference(scaledPixels(enabled,w,h),scaledPixels(control,w,h));
  return applyDetail(base,composite,mask,spec,delta,3,16,protectedMask);
}

export function retainSourceDetail(base,composite,mask,original,spec) {
  const [x,y,w,h]=spec.box;
  const ctx=createCanvas(w,h).getContext('2d');
  ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
  ctx.drawImage(original,x/2,y/2,w/2,h/2,0,0,w,h);
  const delta=grayDifference(ctx.getImageData(0,0,w,h).data,base.getContext('2d').getImageData(x,y,w,h).data);
  return applyDetail(base,composite,mask,spec,delta,6,24);
}
