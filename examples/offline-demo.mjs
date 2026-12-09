import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GlobalFonts } from '@napi-rs/canvas';
import { syntheticPng } from './synthetic-image.mjs';

const cli = fileURLToPath(new URL('../scripts/photo-star-skill.mjs',import.meta.url));
const save = (file,obj) => writeFile(file,JSON.stringify(obj,null,2)+'\n');

export async function runDemo(parent, {finish=false}={}) {
  await mkdir(parent,{recursive:true});
  const root = await mkdtemp(join(resolve(parent),'photo-demo-'));
  function run(action,payload,file='-') {
    const text = execFileSync(process.execPath,[cli,action,file],{cwd:root,encoding:'utf8',windowsHide:true,
      input:file === '-' ? JSON.stringify(payload) : undefined,maxBuffer:4*1024*1024});
    return JSON.parse(text);
  }
  await mkdir(join(root,'inputs'));
  await Promise.all([
    writeFile(join(root,'inputs','gradient.png'),syntheticPng(144,180,1)),
    writeFile(join(root,'inputs','composition-a.png'),syntheticPng()),
    writeFile(join(root,'inputs','composition-b.png'),syntheticPng(144,180,2)),
  ]);
  await save(join(root,'inputs','context.json'),{assets:[{
    id:'geometric-gradient',path:'gradient.png',subject:'object',allowRendererInput:true,
    observations:{
      lighting:[{tag:'soft_light',instruction:'The light-to-dark transition has a broad, soft edge.'}],
      composition:[{tag:'negative_space',instruction:'Leave open space to the right of the shape.'}],
      photo_look:[{tag:'muted',instruction:'Use a restrained range of color saturation.'}],
    },
  }]});
  await save(join(root,'inputs','prepare.json'),{
    requestId:'paper-study',outputsRoot:'../runs',contextFile:'context.json',
    request:{brief:'Geometric still life, soft light, negative space, muted colors.',aspectRatio:'4:5',
      renderer:'external',requireReference:true},
  });
  const prepared = run('prepare',null,join('inputs','prepare.json'));
  if (prepared.status !== 'prepared') throw new Error('Fixture brief did not resolve its reference');
  const runDir = relative(root,prepared.runDir);
  const permit = run('dispatch',{runDir});
  const collected = run('collect',{runDir,attemptId:permit.attemptId,execution:'synthetic',
    submittedArgs:permit.args,nativePath:'inputs/composition-a.png',outputHint:'Procedurally drawn geometric test image'});
  const hash = collected.receipt.media.sha256;
  const observation = (state,note) => ({state,note});
  const review = run('review',{runDir,candidateSha256:hash,reviewer:{kind:'fixture',name:'geometric sample'},
    axes:{
      identity:observation('not_applicable','The input contains geometric shapes.'),
      wardrobe:observation('not_applicable','The input has no clothing.'),
      pose:observation('not_applicable','The input has no articulated figure.'),
      composition:observation('pass','The programmed rectangle occupies the left-center region.'),
      lighting:observation('pass','Background pixel values increase across the width.'),
      photo_look:observation('pass','The example uses a limited RGB palette.'),
      artifact:observation('pass','The generated raster has the expected dimensions and valid PNG structure.'),
    }});
  if (!review.keep) throw new Error('Fixture review did not select the expected candidate');
  const contact = run('contact-sheet',{session:{sessionId:'geometry',candidates:[
    {candidateId:'shape-a',path:'inputs/composition-a.png'},{candidateId:'shape-b',path:'inputs/composition-b.png'},
  ]},sheetPath:'selection/sheet.jpg',mapPath:'selection/key.json'});
  const layers = [{name:'Dot pattern',type:'halftone',rect:[6,145,76,25],pitch:7,radius:2,color:'#f5f1e4',blendMode:'screen',opacity:0.75}];
  const fonts = [['Arial','ArialMT'],['DejaVu Sans','DejaVuSans'],['Liberation Sans','LiberationSans']];
  const font = fonts.find(([family])=>GlobalFonts.has(family));
  if (font) layers.push({name:'Title',type:'text',contents:'PAPER',family:font[0],postScriptName:font[1],
    size:25,x:6,y:35,color:'#ffffff'});
  await save(join(root,'inputs','layout.json'),{version:1,sourceSha256:hash,layers});
  const cover = run('editorial',{runDir,layoutFile:'inputs/layout.json',photoshop:false});
  const grade = finish ? run('finish',{runDir}) : null;
  return {directory:root,fixture:true,execution:collected.receipt.execution,referenceCount:permit.orderedAssets.length,
    selected:relative(root,collected.receipt.media.path),contactSheet:relative(root,contact.sheetPath),
    layeredPsd:relative(root,cover.files.psd),layers:cover.layers.length,
    ...(grade ? {gradePreview:relative(root,grade.artifacts.preview),gradeDimensions:[grade.measurement.after.width,grade.measurement.after.height]} : {})};
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2), positional = args.filter(a=>a !== '--finish');
  if (positional.length > 1) throw new Error('Usage: node examples/offline-demo.mjs [output-parent] [--finish]');
  console.log(JSON.stringify(await runDemo(resolve(positional[0] ?? 'outputs'),{finish:args.includes('--finish')}),null,2));
}
