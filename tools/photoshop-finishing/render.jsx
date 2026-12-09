// Called with paths and numeric controls already validated by apply.mjs.
(function (job) {
    var c = charIDToTypeID;
    var savedDialogs = app.displayDialogs;
    var previous = app.documents.length ? app.activeDocument : null;
    var source, work, reopened, png;

    function pathOf(doc) {
        try { return doc.fullName.fsName.toLowerCase(); } catch (_) { return null; }
    }
    function closeOwned(doc) { if (doc) doc.close(SaveOptions.DONOTSAVECHANGES); }
    function dimensions(doc) { return [doc.width.as("px"), doc.height.as("px")]; }
    function makeAdjustment(type, settings, name) {
        var target = new ActionReference(), make = new ActionDescriptor(), layer = new ActionDescriptor();
        target.putClass(c("AdjL"));
        make.putReference(c("null"), target);
        layer.putString(c("Nm  "), name);
        layer.putObject(c("Type"), type, settings);
        make.putObject(c("Usng"), c("AdjL"), layer);
        executeAction(c("Mk  "), make, DialogModes.NO);
        return work.activeLayer;
    }
    function tone(points) {
        var channel = new ActionReference(), curve = new ActionDescriptor(), entries = new ActionList();
        var oneCurve = new ActionList(), settings = new ActionDescriptor();
        channel.putEnumerated(c("Chnl"), c("Chnl"), c("Cmps"));
        curve.putReference(c("Chnl"), channel);
        for (var i = 0; i < points.length; i++) {
            var point = new ActionDescriptor();
            point.putDouble(c("Hrzn"), points[i][0]);
            point.putDouble(c("Vrtc"), points[i][1]);
            entries.putObject(c("Pnt "), point);
        }
        curve.putList(c("Crv "), entries);
        oneCurve.putObject(c("CrvA"), curve);
        settings.putList(c("Adjs"), oneCurve);
        makeAdjustment(c("Crvs"), settings, "Tone Curve").blendMode = BlendMode.LUMINOSITY;
    }
    function saturation(value) {
        var master = new ActionDescriptor(), entries = new ActionList(), settings = new ActionDescriptor();
        master.putInteger(c("H   "), 0);
        master.putInteger(c("Strt"), value);
        master.putInteger(c("Lght"), 0);
        entries.putObject(c("Hst2"), master);
        settings.putList(c("Adjs"), entries);
        makeAdjustment(c("HStr"), settings, "Saturation");
    }
    function verifyLayer(doc, index, name, kind, blend) {
        var layer = doc.layers[index];
        if (layer.name !== name || layer.kind !== kind || layer.blendMode !== blend ||
            !layer.visible || layer.allLocked) throw Error("PSD layer verification failed: " + name);
    }
    try {
        app.displayDialogs = DialogModes.NO;
        var input = new File(job.source), inputName = input.fsName.toLowerCase();
        var initialIds = {};
        for (var i = 0; i < app.documents.length; i++) {
            initialIds[app.documents[i].id] = true;
            if (pathOf(app.documents[i]) === inputName) throw Error("Source already open in Photoshop");
        }
        var opened = app.open(input);
        if (initialIds[opened.id]) throw Error("Source resolved to an existing Photoshop document");
        source = opened;
        if (source.mode !== DocumentMode.RGB || source.bitsPerChannel !== BitsPerChannelType.EIGHT ||
            source.layers.length !== 1) throw Error("Expected an 8-bit RGB photograph with a single image layer");
        var size = dimensions(source);
        work = source.duplicate("Photo-Star Finishing");
        closeOwned(source); source = null;
        var srgb = "sRGB IEC61966-2.1", openedProfile = "none", colorOperation;
        try { openedProfile = work.colorProfileName; } catch (_) {}
        if (job.inputTag !== "embedded-icc") {
            work.colorProfileName = srgb;
            colorOperation = "assign-srgb";
        } else if (openedProfile === srgb) {
            colorOperation = "retain-srgb";
        } else {
            if (work.colorProfileType === ColorProfile.NONE) throw Error("Photoshop discarded an embedded profile");
            work.convertProfile(srgb, Intent.RELATIVECOLORIMETRIC, true, false);
            colorOperation = "convert-opened-profile-to-srgb";
        }
        if (work.colorProfileName !== srgb) throw Error("Could not set the sRGB working document profile");
        // The identity curve also leaves a switchable, editable layer on no-op recipes.
        if (job.saturation !== 0) saturation(job.saturation);
        tone(job.curve);
        var psdOptions = new PhotoshopSaveOptions();
        psdOptions.layers = true;
        psdOptions.embedColorProfile = true;
        work.saveAs(new File(job.psd), psdOptions, true, Extension.LOWERCASE);
        closeOwned(work); work = null;
        reopened = app.open(new File(job.psd));
        var hasSat = job.saturation !== 0;
        if (String(dimensions(reopened)) !== String(size) || reopened.layers.length !== (hasSat ? 3 : 2) ||
            reopened.colorProfileName !== srgb)
            throw Error("PSD dimensions or layer count changed");
        verifyLayer(reopened, 0, "Tone Curve", LayerKind.CURVES, BlendMode.LUMINOSITY);
        if (hasSat) verifyLayer(reopened, 1, "Saturation", LayerKind.HUESATURATION, BlendMode.NORMAL);
        var pngOptions = new PNGSaveOptions();
        pngOptions.interlaced = false;
        reopened.saveAs(new File(job.preview), pngOptions, true, Extension.LOWERCASE);
        closeOwned(reopened); reopened = null;
        png = app.open(new File(job.preview));
        if (String(dimensions(png)) !== String(size)) throw Error("PNG dimensions changed");
        var pngOpenedProfile = "none";
        try { pngOpenedProfile = png.colorProfileName; } catch (_) {}
        return app.version + "|" + size[0] + "|" + size[1] + "|" + encodeURIComponent(openedProfile) +
            "|" + colorOperation + "|" + encodeURIComponent(pngOpenedProfile);
    } finally {
        try { closeOwned(png); } finally {
            try { closeOwned(reopened); } finally {
                try { closeOwned(work); } finally {
                    try { closeOwned(source); } finally {
                        try { if (previous) app.activeDocument = previous; } finally { app.displayDialogs = savedDialogs; }
                    }
                }
            }
        }
    }
})(PHOTO_STAR_JOB)
