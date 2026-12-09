// Rebuild only the photo stack in a duplicate of the original layered cover.
(function(job){
  var prior=app.documents.length?app.activeDocument:null,dialogs=app.displayDialogs,units=app.preferences.rulerUnits;
  var work,opened,check,flat,phase='open',cid=charIDToTypeID,sid=stringIDToTypeID;
  function close(doc){if(doc)doc.close(SaveOptions.DONOTSAVECHANGES);}
  function b(layer){var v=layer.bounds;return [v[0].as('px'),v[1].as('px'),v[2].as('px'),v[3].as('px')];}
  function currentAction(layer,doc){doc.activeLayer=layer;var r=new ActionReference();r.putEnumerated(cid('Lyr '),cid('Ordn'),cid('Trgt'));return executeActionGet(r);}
  function design(stack,doc,prefix,rows){
    for(var i=0;i<stack.length;i++){
      var layer=stack[i],name=prefix+'/'+i+' '+layer.name,desc=currentAction(layer,doc);
      var mk=sid('hasUserMask'),kind=layer.typename==='LayerSet'?'group':String(layer.kind);
      var row={name:name,kind:kind,mask:desc.hasKey(mk)&&desc.getBoolean(mk),visible:layer.visible};
      if(layer.typename==='ArtLayer'){
        row.clipped=layer.grouped;
        if(layer.kind===LayerKind.TEXT){row.copy=layer.textItem.contents;row.font=layer.textItem.font;}
        if(layer.kind===LayerKind.TEXT || layer.kind===LayerKind.SMARTOBJECT)row.bounds=b(layer);
      }
      rows.push(row);
      if(layer.typename==='LayerSet')design(layer.layers,doc,name,rows);
    }
  }
  function inventory(doc,count){var list=[],selected=[];for(var i=0;i<count;i++)selected.push(doc.layers[i]);design(selected,doc,'',list);return list;}
  function compare(before,after){
    if(before.length!==after.length)throw Error('Design layer count changed');
    for(var i=0;i<before.length;i++){
      var a=before[i],c=after[i];
      if(a.name!==c.name||a.kind!==c.kind||a.mask!==c.mask||a.copy!==c.copy||a.font!==c.font||a.clipped!==c.clipped||a.visible!==c.visible)throw Error('Design layer changed '+a.name);
      if(a.bounds)for(var j=0;j<4;j++)if(Math.abs(a.bounds[j]*2-c.bounds[j])>8)throw Error('Design registration changed '+a.name+' '+a.bounds+' -> '+c.bounds);
    }
  }
  function bring(file,dest,name,box){
    var src,layer;
    try {
      src=app.open(new File(file));var sourceLayer=src.activeLayer,bb=b(sourceLayer);
      if(src.width.as('px')!==box[2]||src.height.as('px')!==box[3])throw Error('Unexpected dimensions in '+name);
      layer=sourceLayer.duplicate(work);app.activeDocument=work;
      if(dest.typename==='LayerSet')layer.move(dest,ElementPlacement.INSIDE);else layer.move(dest,ElementPlacement.PLACEBEFORE);
      var placed=b(layer);layer.translate(UnitValue(box[0]+bb[0]-placed[0],'px'),UnitValue(box[1]+bb[1]-placed[1],'px'));
      layer.name=name;return layer;
    }finally{close(src);app.activeDocument=work;}
  }
  try{
    app.displayDialogs=DialogModes.NO;app.preferences.rulerUnits=Units.PIXELS;
    var file=new File(job.cover),existing=null;
    for(var i=0;i<app.documents.length;i++){try{if(app.documents[i].fullName.fsName.toLowerCase()===file.fsName.toLowerCase())existing=app.documents[i];}catch(ignored){}}
    if(existing){if(!existing.saved)throw Error('The source cover has unsaved changes');work=existing.duplicate('Photo-Star 2x cover');}
    else{opened=app.open(file);work=opened.duplicate('Photo-Star 2x cover');close(opened);opened=null;}
    app.activeDocument=work;
    var count=work.layers.length-1,designLayers=inventory(work,count);
    var base=work.layers[count];
    if(base.typename!=='ArtLayer'||base.kind!==LayerKind.NORMAL||!base.visible||base.opacity!==100)throw Error('A full native photo base is required');
    phase='scale design';
    var desc=new ActionDescriptor();
    desc.putUnitDouble(cid('Wdth'),cid('#Pxl'),job.size[0]);desc.putUnitDouble(cid('Hght'),cid('#Pxl'),job.size[1]);
    desc.putBoolean(cid('CnsP'),true);desc.putBoolean(sid('scaleStyles'),true);
    desc.putEnumerated(cid('Intr'),cid('Intp'),cid('Bcbc'));executeAction(cid('ImgS'),desc,DialogModes.NO);
    phase='replace photo';
    var sr=bring(job.base,base,'Photo - RealESRGAN 2x',[0,0,job.size[0],job.size[1]]);
    base.remove();
    if(job.layers.length){
      var group=work.layerSets.add();group.name='Portrait texture';group.move(sr,ElementPlacement.PLACEBEFORE);
      for(var j=0;j<job.layers.length;j++){
        var item=job.layers[j],label={skin:'Skin texture - LoRA',hair:'Hair strands - LoRA',source:'Texture from original photograph'}[item.role];
        if(item.changedPixels)bring(item.path,group,label,item.box);
        else{var empty=group.artLayers.add();empty.name=label;}
      }
      work.activeLayer=group;
    }
    phase='save';
    var psd=new PhotoshopSaveOptions();psd.layers=true;psd.embedColorProfile=true;
    work.saveAs(new File(job.psd),psd,true,Extension.LOWERCASE);close(work);work=null;
    check=app.open(new File(job.psd));phase='native design readback';
    if(check.width.as('px')!==job.size[0]||check.height.as('px')!==job.size[1])throw Error('Saved cover is not 2x');
    compare(designLayers,inventory(check,count));
    if(check.layers[check.layers.length-1].name!=='Photo - RealESRGAN 2x')throw Error('Native photo base changed');
    if(job.layers.length){var test=check.layers[count];if(test.typename!=='LayerSet'||test.layers.length!==job.layers.length)throw Error('Native LoRA layers missing');}
    var jpg=new JPEGSaveOptions();jpg.quality=12;jpg.embedColorProfile=true;
    check.saveAs(new File(job.jpg),jpg,true,Extension.LOWERCASE);
    phase='verify photo-only composite';flat=check.duplicate('Photo-Star pixel check');for(j=0;j<count;j++)flat.layers[j].visible=false;
    flat.saveAs(new File(job.proof),new PNGSaveOptions(),true,Extension.LOWERCASE);
    return String(app.version);
  }catch(e){throw Error(phase+': '+e.message+' (line '+e.line+')');}
  finally{try{close(flat);close(check);close(work);close(opened);}finally{app.displayDialogs=dialogs;app.preferences.rulerUnits=units;if(prior)app.activeDocument=prior;}}
})(PHOTO_STAR_UPSCALE)
