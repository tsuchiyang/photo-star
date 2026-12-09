// Photoshop composes the editable magazine page on a duplicate.
(function (job) {
    var priorDialogs = app.displayDialogs, prior = app.documents.length ? app.activeDocument : null;
    var input, work, reopened;
    function close(doc) { if (doc) doc.close(SaveOptions.DONOTSAVECHANGES); }
    function verify(doc) {
        if (doc.width.as('px') !== job.width || doc.height.as('px') !== job.height ||
            doc.layers.length !== job.layers.length + 1 || doc.layers[doc.layers.length - 1].name !== 'Photo / Original')
            throw Error('Unexpected editorial dimensions or layer stack');
        for (var i = 0; i < job.layers.length; i++) {
            var expected = job.layers[i], layer = doc.layers[job.layers.length - 1 - i];
            doc.activeLayer = layer;
            var target = new ActionReference();
            target.putEnumerated(charIDToTypeID('Lyr '), charIDToTypeID('Ordn'), charIDToTypeID('Trgt'));
            var desc = executeActionGet(target), key = stringIDToTypeID('hasUserMask');
            var hasMask = desc.hasKey(key) && desc.getBoolean(key);
            var blends = {'normal':BlendMode.NORMAL,'multiply':BlendMode.MULTIPLY,'screen':BlendMode.SCREEN,'soft light':BlendMode.SOFTLIGHT};
            if (layer.name !== expected.name || hasMask !== expected.behindSubject || layer.blendMode !== blends[expected.blendMode] ||
                Math.abs(layer.opacity / 100 - expected.opacity) > 0.011 || !layer.visible)
                throw Error('Layer settings changed: ' + expected.name);
            if (expected.type === 'text') {
                if (layer.kind !== LayerKind.TEXT || layer.textItem.contents !== expected.contents ||
                    layer.textItem.font !== expected.font) throw Error('Native type differs: ' + expected.name);
            } else if (layer.kind !== LayerKind.NORMAL) throw Error('Expected independent effect: ' + expected.name);
        }
    }
    try {
        app.displayDialogs = DialogModes.NO;
        var path = new File(job.psd), names = {}, i;
        for (i = 0; i < app.documents.length; i++) {
            names[app.documents[i].id] = true;
            try { if (app.documents[i].fullName.fsName.toLowerCase() === path.fsName.toLowerCase()) throw 'open'; }
            catch (error) { if (error === 'open') throw Error('Editorial PSD is already open'); }
        }
        var opened = app.open(path);
        if (names[opened.id]) throw Error('Refusing to take over an open document');
        input = opened;
        work = input.duplicate('Photo-Star editorial');
        close(input); input = null;
        var base = work.layers[work.layers.length - 1];
        if (base.isBackgroundLayer) {
            base.isBackgroundLayer = false;
            base.name = 'Photo / Original';
        }
        verify(work);
        // Recompose live point type with Photoshop's own text engine and fonts.
        for (i = 0; i < work.layers.length; i++) {
            var layer = work.layers[i];
            if (i < job.layers.length) {
                var spec = job.layers[job.layers.length - 1 - i];
                var transfer = {'normal':BlendMode.NORMAL,'multiply':BlendMode.MULTIPLY,'screen':BlendMode.SCREEN,'soft light':BlendMode.SOFTLIGHT};
                layer.blendMode = transfer[spec.blendMode];
                layer.opacity = spec.opacity * 100;
            }
            if (layer.kind !== LayerKind.TEXT) continue;
            var copy = layer.textItem.contents;
            layer.textItem.contents = copy + ' ';
            layer.textItem.contents = copy;
        }
        var options = new PhotoshopSaveOptions();
        options.layers = true;
        options.embedColorProfile = true;
        work.saveAs(new File(job.native),options,true,Extension.LOWERCASE);
        close(work); work = null;
        reopened = app.open(new File(job.native));
        verify(reopened);
        reopened.saveAs(new File(job.preview),new PNGSaveOptions(),true,Extension.LOWERCASE);
        return app.version.toString();
    } finally {
        close(reopened); close(work); close(input);
        app.displayDialogs = priorDialogs;
        if (prior) app.activeDocument = prior;
    }
})(PHOTO_STAR_JOB)
