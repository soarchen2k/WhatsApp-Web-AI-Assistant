const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const JSZip = require('jszip');
// JSZip's browser Blob reader is supplied explicitly in the Node test runtime.
global.FileReader = class {
  readAsArrayBuffer(blob) { blob.arrayBuffer().then(result => { this.result = result; this.onload?.({ target: this }); }, error => { this.error = error; this.onerror?.(error); }); }
};

(async () => {
  const policy = await import('../src/media-policy.mjs');
  const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');
  const start = source.indexOf('class WhatsAppAI');
  const end = source.indexOf('// Listen for messages from popup');
  assert(start >= 0 && end > start, 'Unable to locate WhatsAppAI class');

  function harness(markup) {
    const { window } = parseHTML('<!doctype html><html><body>' + markup + '</body></html>');
    const { document } = window;
    const posted = [];
    window.innerWidth = 1400;
    window.innerHeight = 1000;
    window.postMessage = message => posted.push(message);
    // linkedom supplies selectors/events, while these fixtures supply layout.
    window.Element.prototype.getBoundingClientRect = function () {
      const [left, top, width, height] = (this.getAttribute('data-rect') || '20,20,40,40').split(',').map(Number);
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
    };
    const context = vm.createContext({
      console, Blob, JSZip, Element: window.Element, document, window,
      getComputedStyle: node => ({ display: node.style.display || 'block', visibility: node.style.visibility || 'visible', opacity: node.style.opacity || '1' }),
      KeyboardEvent: class extends window.Event {
        constructor(type, options) { super(type, options); this.key = options.key; }
      },
      AbortController, setTimeout, clearTimeout,
      location: { origin: 'https://web.whatsapp.com' },
      MEDIA_CONTENT_SOURCE: 'whatsapp-ai-content',
      MEDIA_HOOK_SOURCE: 'whatsapp-ai-media-hook',
      inferAttachmentKind: policy.inferAttachmentKind,
      chooseBestAttachmentRenditions: policy.chooseBestAttachmentRenditions,
      safeAttachmentFilename: policy.safeAttachmentFilename,
      t: key => key
    });
    vm.runInContext(source.slice(start, end) + '; globalThis.WhatsAppAI = WhatsAppAI;', context);
    const app = Object.create(context.WhatsAppAI.prototype);
    app.mediaAttachmentKeys = new WeakMap();
    app.mediaAttachmentSequence = 0;
    app.videoCaptureSequence = 0;
    app.messageCache = new Map();
    app.sleep = async () => {};
    return { app, document, window, posted, context };
  }

  // Exercise the actual content bridge and MAIN-world hook together. Only the
  // browser's object-URL storage, local fetch, and postMessage transport are fake.
  function connectMediaHook(fixture) {
    const { app, posted, context } = fixture;
    const listeners = [];
    // linkedom proxies window properties through Node's global object. Keep the
    // hook installation flag and message listeners isolated for each fixture.
    const window = {
      innerWidth: 1400, innerHeight: 1000,
      addEventListener(type, listener) { if (type === 'message') listeners.push(listener); }
    };
    context.window = window;
    const urls = new Map();
    let sequence = 0;
    const hookURL = {
      createObjectURL(blob) { const url = 'blob:fixture-' + (++sequence); urls.set(url, blob); return url; },
      revokeObjectURL(url) { urls.delete(url); }
    };
    class DownloadAnchor {
      constructor(href, filename) { this.href = href; this.download = filename; this.nativeClicks = 0; }
      hasAttribute(name) { return name === 'download'; }
      getAttribute(name) { return name === 'href' ? this.href : name === 'download' ? this.download : null; }
      click() { this.nativeClicks++; }
    }
    window.postMessage = message => {
      posted.push(message);
      queueMicrotask(() => {
        const event = { source: window, origin: 'https://web.whatsapp.com', data: message };
        for (const listener of listeners) listener(event);
      });
    };
    context.URL = hookURL;
    context.HTMLAnchorElement = DownloadAnchor;
    context.fetch = async url => {
      const blob = urls.get(url);
      return { ok: Boolean(blob), headers: { get: name => blob && name === 'content-type' ? blob.type : null }, blob: async () => blob };
    };
    app.pendingVideoCaptureRequests = new Map();
    app.videoBlobCache = new Map();
    app.setupMediaCaptureBridge();
    vm.runInContext(fs.readFileSync(require.resolve('../media-hook.js'), 'utf8'), context);
    app.sleep = async () => new Promise(resolve => setImmediate(resolve));
    return { hookURL, DownloadAnchor };
  }

  const failures = [];
  let passed = 0;
  async function test(name, run) {
    try { await run(); passed++; console.log('PASS ' + name); }
    catch (error) { failures.push({ name, error }); console.error('FAIL ' + name + '\n' + error.stack); }
  }

  function documentMarkup() {
    return '<div id="message">' +
      '<div id="pdf" data-testid="document-message" data-attachment-id="pdf-original" role="button">' +
        '<div data-testid="document-thumb"><span data-icon="document-pdf"><svg><path></path></svg></span></div>' +
        '<span title="Quarterly financial report 2026.pdf">Quarterly financial report 2026.pdf</span>' +
        '<button id="download"><span data-icon="download"><svg><path></path></svg></span></button>' +
      '</div>' +
      '<div data-testid="quoted-message"><div data-testid="document-message" data-attachment-id="pdf-quote">' +
        '<span data-icon="document-pdf"></span><span title="Quoted report.pdf">Quoted report.pdf</span>' +
      '</div><img src="blob:quoted-photo"></div>' +
      '</div>';
  }

  await test('no-href PDF cards preserve spaced filenames and collapse nested icons', () => {
    const { app, document } = harness(documentMarkup());
    const root = document.getElementById('message');
    const cards = app.getDownloadableAttachmentCards(root);
    assert.strictEqual(cards.length, 2, 'one card per document, including the quoted document');
    assert.strictEqual(cards[0].node, document.getElementById('pdf'));
    assert.strictEqual(cards[0].filename, 'Quarterly financial report 2026.pdf');
    assert.strictEqual(cards[0].mimeType, 'application/pdf');
    assert.strictEqual(cards[0].kind, 'file');
    const media = app.extractMediaFromElement(root, { excludeQuoted: true });
    assert.strictEqual(media.length, 1, 'quoted PDFs/photos must not become direct attachments');
    assert.strictEqual(media[0].filename, cards[0].filename);
    assert.strictEqual(media[0].stableAttachmentId, 'pdf-original');
    assert.strictEqual(media[0].requiresDownload, true);
    assert(media[0].src.startsWith('attachment:'));
    const quote = root.querySelector('[data-testid="quoted-message"]');
    const quoted = app.extractMediaFromElement(quote);
    assert.strictEqual(quoted.filter(item => item.kind === 'file').length, 1);
    assert.strictEqual(quoted.filter(item => item.kind === 'image').length, 1);
  });

  await test('tiny original PDF is captured by its real nested download control and validated', async () => {
    const { app, document, posted } = harness(documentMarkup());
    const root = document.getElementById('message');
    const media = { ...app.extractMediaFromElement(root, { excludeQuoted: true })[0], role: 'attachment', index: 0 };
    const original = new Blob(['%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF'], { type: 'application/pdf' });
    assert(original.size < 128, 'fixture must exercise valid tiny documents');
    let clicked = 0;
    document.getElementById('download').addEventListener('click', () => clicked++);
    app.fetchMediaBlob = async () => { throw new Error('No direct URL'); };
    app.getPersistentMessageKey = () => 'chat|message';
    app.beginAttachmentCapture = async (_key, descriptor) => { assert.strictEqual(descriptor.filename, media.filename); return true; };
    app.requestCapturedAttachmentBlob = async () => ({ blob: original, src: 'blob:original-pdf' });
    app.showExportProgress = () => {};
    const captured = await app.captureAttachmentForMessage({ element: root }, media);
    assert.strictEqual(clicked, 1);
    assert.strictEqual(captured.blob, original);
    assert.strictEqual(await captured.blob.text(), await original.text());
    assert.strictEqual(captured.filename, media.filename);
    assert.strictEqual(await app.validateAttachmentBlob({ ...media, blob: original }), original);
    assert(posted.some(message => message.type === 'end-attachment-capture'));
    await assert.rejects(app.validateAttachmentBlob({ ...media, blob: new Blob(['<html>login</html>'], { type: 'text/html' }) }), /web page/);
    await assert.rejects(app.validateAttachmentBlob({ ...media, blob: new Blob(['not PDF'], { type: 'application/pdf' }) }), /PDF bytes/);
    await assert.rejects(app.validateAttachmentBlob({ ...media, blob: new Blob([]) }), /empty/);
  });

  for (const outerButton of [false, true]) {
    await test('album +7 ignores unlabelled +1 sender prefix (outer button=' + outerButton + ')', () => {
      const { app, document } = harness('<div id="message"><div' + (outerButton ? ' role="button"' : '') + '>' +
        '<span><span>+1</span> (555) 010-0000</span>' +
        '<div data-testid="video-content"><img src="blob:poster"></div>' +
        '<div data-testid="image-thumb"><img src="blob:one"></div>' +
        '<div data-testid="image-thumb"><img src="blob:two"></div>' +
        '<div data-testid="image-thumb"><img src="blob:three"><span id="badge">+7</span></div>' +
        '</div></div>');
      const root = document.getElementById('message');
      const badge = app.findAlbumMoreTile(root);
      assert.strictEqual(badge, document.getElementById('badge'));
      assert.strictEqual(app.getAlbumExpectedCount(root, badge), 11);
    });
  }

  function openingFixture() {
    return harness('<div id="bubble">' +
      '<div data-testid="video-content"><img src="blob:poster"></div>' +
      '<div id="photo" data-testid="image-thumb"><img id="photo-image" src="blob:photo"></div>' +
      '<div data-testid="image-thumb"><img src="blob:two"></div>' +
      '<div data-testid="image-thumb"><img src="blob:three"><span id="badge">+7</span></div>' +
      '</div><div id="portal" data-rect="0,0,1400,900" hidden>' +
      '<header><button><span data-icon="x-viewer"></span></button><button><span data-icon="download"></span></button></header>' +
      '<div><img id="active-photo" src="blob:original" data-rect="100,100,800,600"></div>' +
      '<button id="previous"><span data-icon="chevron-left"></span></button>' +
      '<button id="next"><span data-icon="chevron-right"></span></button></div>');
  }

  await test('gallery detects an unmarked portal by its controls and central photo', () => {
    const { app, document } = openingFixture();
    const portal = document.getElementById('portal');
    assert.strictEqual(app.findMediaGalleryViewer(), null);
    portal.removeAttribute('hidden');
    assert.strictEqual(app.findMediaGalleryViewer(), portal);
    assert.strictEqual(app.getActiveGalleryMedia(portal).node, document.getElementById('active-photo'));
    assert.strictEqual(app.findGalleryNavigationButton(portal, 'next'), document.getElementById('next'));
    portal.querySelector('header').remove();
    assert.strictEqual(app.findMediaGalleryViewer(), null, 'chat photos and arrows alone must not become a viewer');
  });

  for (const opensOn of ['image', 'tile', 'badge']) {
    await test('album opens through ' + opensOn + ' after earlier targets do nothing', async () => {
      const { app, document } = openingFixture();
      const root = document.getElementById('bubble');
      const portal = document.getElementById('portal');
      const targets = { image: document.getElementById('photo-image'), tile: document.getElementById('photo'), badge: document.getElementById('badge') };
      const clicks = [];
      for (const [name, target] of Object.entries(targets)) {
        target.addEventListener('click', event => {
          event.stopPropagation();
          clicks.push(name);
          if (name === opensOn) portal.removeAttribute('hidden');
        });
      }
      const opened = await app.openAlbumViewer(root, app.getAlbumMediaTiles(root), app.findAlbumMoreTile(root));
      assert.strictEqual(opened.viewer, portal);
      assert.deepStrictEqual(clicks, opensOn === 'image' ? ['image'] : opensOn === 'tile' ? ['image', 'tile'] : ['image', 'tile', 'badge']);
      assert.strictEqual(opened.initialOffset, opensOn === 'badge' ? 3 : 1);
    });
  }

  for (const viaToolbar of [false, true]) {
    await test('PDF card preview captures exact bytes through real hook (toolbar=' + viaToolbar + ') and closes', async () => {
      const filename = 'Document numérisé.pdf';
      const fixture = harness('<div id="message"><div id="pdf" data-testid="document-message" role="button">' +
        '<span data-icon="document-pdf"></span><span title="' + filename + '">' + filename + '</span></div></div>' +
        '<div id="existing" role="dialog" aria-label="' + filename.normalize('NFC') + '"><iframe src="blob:existing"></iframe></div>');
      const { app, document, posted } = fixture;
      const { hookURL, DownloadAnchor } = connectMediaHook(fixture);
      const root = document.getElementById('message');
      const media = { ...app.extractMediaFromElement(root)[0], role: 'attachment', index: 0 };
      const bytes = Buffer.from('%PDF-1.7\nreceived original\n%%EOF');
      const original = new Blob([bytes], { type: 'application/pdf' });
      let previewUrl, downloadUrl, toolbarClicks = 0, closes = 0;
      app.fetchMediaBlob = async () => { throw new Error('No direct URL'); };
      app.getPersistentMessageKey = () => 'chat|pdf';
      app.showExportProgress = () => {};
      document.getElementById('pdf').addEventListener('click', () => {
        assert.strictEqual(app.pendingVideoCaptureRequests.size, 1, 'register capture before opening preview');
        hookURL.createObjectURL(new Blob(['%PDF-unrelated prefetch'], { type: 'application/pdf' }));
        previewUrl = viaToolbar ? 'blob:preview-not-readable' : hookURL.createObjectURL(original);
        const preview = document.createElement('div');
        preview.id = 'opened-preview';
        preview.setAttribute('role', 'dialog');
        preview.innerHTML = '<span>' + filename.normalize('NFC') + '</span><iframe src="' + previewUrl + '"></iframe>' +
          '<button id="preview-download" aria-label="Télécharger"><span data-icon="download"></span></button>' +
          '<button id="preview-close"><span data-icon="x-viewer"></span></button>';
        document.body.appendChild(preview);
        preview.querySelector('#preview-download').addEventListener('click', () => {
          toolbarClicks++;
          if (viaToolbar) {
            downloadUrl = hookURL.createObjectURL(original);
            new DownloadAnchor(downloadUrl, filename.normalize('NFC')).click();
          }
        });
        preview.querySelector('#preview-close').addEventListener('click', () => { closes++; preview.remove(); });
      });
      const captured = await app.captureAttachmentForMessage({ element: root }, media);
      assert.deepStrictEqual(Buffer.from(await captured.blob.arrayBuffer()), bytes);
      assert.strictEqual(captured.filename, filename);
      assert.strictEqual(captured.src, viaToolbar ? downloadUrl : previewUrl);
      assert.strictEqual(toolbarClicks, 1);
      assert.strictEqual(closes, 1);
      assert.strictEqual(document.getElementById('opened-preview'), null);
      assert(document.getElementById('existing'), 'pre-existing preview must remain open');
      const binding = posted.find(message => message.type === 'bind-attachment-preview');
      assert(binding);
      assert.strictEqual(binding.url, previewUrl);
      assert.strictEqual(binding.filename, filename);
      assert.strictEqual(binding.kind, 'file');
      const reply = posted.find(message => message.type === 'attachment-blob');
      assert(reply, 'real MAIN-world hook must answer the real content request');
      assert.strictEqual(reply.contextKey, binding.contextKey);
      assert.strictEqual(app.pendingVideoCaptureRequests.size, 0);
      assert(posted.some(message => message.type === 'end-attachment-capture' && message.contextKey === binding.contextKey));
    });
  }

  await test('DOCX direct download still captures original bytes through the real bridge', async () => {
    const filename = 'Company_Information_Form_EN_FR.docx';
    const fixture = harness('<div id="message"><div data-testid="document-message" role="button">' +
      '<span data-icon="document"></span><span title="' + filename + '">' + filename + '</span>' +
      '<button id="docx-download"><span data-icon="download"></span></button></div></div>');
    const { app, document, posted } = fixture;
    const { hookURL, DownloadAnchor } = connectMediaHook(fixture);
    const root = document.getElementById('message');
    const media = { ...app.extractMediaFromElement(root)[0], role: 'attachment', index: 0 };
    const bytes = Buffer.from([80, 75, 3, 4, 0, 255, 128, 42]);
    const original = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    let clicks = 0;
    app.fetchMediaBlob = async () => { throw new Error('No direct URL'); };
    app.getPersistentMessageKey = () => 'chat|docx';
    app.showExportProgress = () => {};
    document.getElementById('docx-download').addEventListener('click', event => {
      event.stopPropagation();
      clicks++;
      const url = hookURL.createObjectURL(original);
      new DownloadAnchor(url, filename).click();
    });
    const captured = await app.captureAttachmentForMessage({ element: root }, media);
    assert.strictEqual(clicks, 1);
    assert.strictEqual(captured.filename, filename);
    assert.deepStrictEqual(Buffer.from(await captured.blob.arrayBuffer()), bytes);
    assert.strictEqual(app.pendingVideoCaptureRequests.size, 0);
    assert(!posted.some(message => message.type === 'bind-attachment-preview'));
    assert(posted.some(message => message.type === 'attachment-blob'));
    assert(posted.some(message => message.type === 'end-attachment-capture'));
  });

  await test('real gallery selectors ignore hidden videos/filmstrip and find icon-only controls', () => {
    const { app, document } = harness(
      '<div id="viewer" data-testid="media-viewer" data-rect="0,0,1400,900">' +
        '<div aria-hidden="true"><div data-testid="video-content" data-rect="0,0,1200,800"><video src="blob:hidden-video" data-rect="0,0,1200,800"></video></div></div>' +
        '<div data-testid="media-filmstrip"><img src="blob:filmstrip" data-rect="0,0,1300,850"></div>' +
        '<img id="active" data-media-id="photo-active" src="blob:active-photo" data-rect="100,100,800,600">' +
        '<img id="offscreen" src="blob:offscreen" data-rect="1500,0,2000,2000">' +
        '<img id="css-hidden" style="display:none" src="blob:css-hidden" data-rect="0,0,1300,850">' +
        '<img id="transparent" style="opacity:0" src="blob:transparent" data-rect="0,0,1300,850">' +
        '<div inert><img id="inert-media" src="blob:inert" data-rect="0,0,1300,850"></div>' +
        '<button id="hidden-next" hidden><span data-icon="chevron-right"></span></button>' +
        '<button id="next"><span><svg data-icon="chevron-right"><path></path></svg></span></button>' +
        '<button id="previous"><svg data-icon="chevron-left"><path></path></svg></button>' +
        '<button id="back" aria-label="Back to chat"></button>' +
      '</div><div role="dialog" hidden><img src="blob:hidden-dialog" data-rect="0,0,1000,800"></div>'
    );
    const viewer = document.getElementById('viewer');
    assert.strictEqual(viewer.ownerDocument, document);
    assert(document.body.contains(viewer));
    assert.strictEqual(app.findMediaGalleryViewer(), viewer);
    assert.strictEqual(app.isGalleryNodeVisible(document.getElementById('hidden-next')), false);
    assert.strictEqual(app.isGalleryNodeVisible(document.getElementById('offscreen')), false);
    for (const id of ['css-hidden', 'transparent', 'inert-media']) {
      assert.strictEqual(app.isGalleryNodeVisible(document.getElementById(id)), false, id + ' must be excluded');
    }
    const media = app.getActiveGalleryMedia(viewer);
    assert.strictEqual(media.node, document.getElementById('active'));
    assert.strictEqual(media.src, 'blob:active-photo');
    assert.strictEqual(media.kind, 'image');
    assert.strictEqual(media.stableAttachmentId, 'photo-active');
    assert.strictEqual(app.findGalleryNavigationButton(viewer, 'next'), document.getElementById('next'));
    assert.strictEqual(app.findGalleryNavigationButton(viewer, 'previous'), document.getElementById('previous'));
    document.getElementById('next').setAttribute('aria-disabled', 'true');
    assert.strictEqual(app.findGalleryNavigationButton(viewer, 'next'), null);
  });

  function albumFixture({ failSources = [], includeVideos = true, stopAfter = null } = {}) {
    const entries = Array.from({ length: 11 }, (_, index) => ({
      src: 'blob:album-' + index, kind: [0, 4, 8].includes(index) ? 'video' : 'image', id: 'attachment-' + index, owner: 'album-message'
    }));
    const before = { src: 'blob:unrelated-before', kind: 'image', id: 'before', owner: 'other-before' };
    const after = { src: 'blob:unrelated-after', kind: 'video', id: 'after', owner: 'other-after' };
    const all = [before, ...entries, after];
    const { app, document } = harness(
      '<div id="bubble">' +
        '<div id="tile-0" data-testid="video-content"><img src="blob:poster-0"><span data-testid="media-play"></span></div>' +
        '<div id="tile-1" data-testid="image-thumb"><img src="blob:preview-1"></div>' +
        '<div id="tile-2" data-testid="image-thumb"><img src="blob:preview-2"></div>' +
        '<div id="tile-3" data-testid="image-thumb" role="button"><img src="blob:preview-3"><span>+7</span></div>' +
      '</div>' +
      '<div id="viewer" data-testid="media-viewer" data-rect="0,0,1400,900" hidden>' +
        '<div aria-hidden="true"><video src="blob:stale-video" data-rect="0,0,1300,850"></video></div>' +
        '<div data-testid="media-filmstrip"><img src="blob:filmstrip" data-rect="0,0,1300,850"></div>' +
        '<div id="stage"></div><span id="counter"></span>' +
        '<button id="previous"><svg data-icon="chevron-left"></svg></button>' +
        '<button id="next"><svg data-icon="chevron-right"></svg></button>' +
        '<button id="close"><svg data-icon="x-viewer"></svg></button>' +
      '</div>'
    );
    const viewer = document.getElementById('viewer');
    let current = -1, closed = false;
    const visited = [], openedTiles = [], requested = [], persisted = [];
    const blobs = new Map(entries.map((entry, index) => [entry.src, new Blob([entry.src + ':' + index + ':'.repeat(256)], { type: entry.kind === 'video' ? 'video/mp4' : 'image/jpeg' })]));
    function render() {
      const entry = all[current];
      visited.push(entry.src);
      document.getElementById('stage').innerHTML = '<div data-message-id="' + entry.owner + '">' +
        (entry.kind === 'video'
          ? '<div data-testid="video-content" data-media-id="' + entry.id + '" data-rect="100,100,800,600"><video src="' + entry.src + '" data-rect="100,100,800,600"></video></div>'
          : '<img data-media-id="' + entry.id + '" src="' + entry.src + '" data-rect="100,100,800,600">') + '</div>';
      document.getElementById('counter').textContent = (current + 1) + ' of ' + all.length;
      document.getElementById('previous').disabled = current === 0;
      document.getElementById('next').disabled = current === all.length - 1 || (stopAfter !== null && current === stopAfter + 1);
    }
    for (let index = 0; index < 4; index++) {
      document.getElementById('tile-' + index).addEventListener('click', () => {
        openedTiles.push(index); current = index + 1; viewer.removeAttribute('hidden'); render();
      });
    }
    document.getElementById('previous').addEventListener('click', event => {
      if (!event.currentTarget.disabled) { current--; render(); }
    });
    document.getElementById('next').addEventListener('click', event => {
      if (!event.currentTarget.disabled) { current++; render(); }
    });
    document.getElementById('close').addEventListener('click', () => { closed = true; viewer.setAttribute('hidden', ''); });
    async function exactBlob(media) {
      requested.push(media.src);
      assert(blobs.has(media.src), 'must not fetch unrelated, poster, or filmstrip media: ' + media.src);
      if (failSources.includes(media.src)) throw new Error('fixture unavailable: ' + media.src);
      return blobs.get(media.src);
    }
    app.fetchMediaBlob = exactBlob;
    app.captureVideoForMessage = async (_message, media, index, root) => {
      assert.strictEqual(root, viewer, 'capture must target the open viewer');
      assert.strictEqual(media.length, 1);
      assert.strictEqual(media[0].index, index);
      return { blob: await exactBlob(media[0]), src: media[0].src };
    };
    app.persistMediaAsset = async (_message, media, blob) => { persisted.push({ ...media, blob }); };
    app.scheduleCacheSave = () => {};
    const message = { messageId: 'album-message', element: document.getElementById('bubble') };
    return { app, document, entries, blobs, message, visited, requested, persisted, openedTiles, isClosed: () => closed, includeVideos };
  }

  for (const includeVideos of [true, false]) {
    await test('11-item album stays within a larger chat and normalizes video indexes (videos=' + includeVideos + ')', async () => {
      const fixture = albumFixture({ includeVideos });
      const { app, document, entries, message, persisted, openedTiles } = fixture;
      assert.strictEqual(app.getAlbumExpectedCount(message.element, app.findAlbumMoreTile(message.element)), 11);
      const result = await app.captureExpandedAlbumMedia(message, { includeVideos });
      const wanted = entries.filter(entry => includeVideos || entry.kind !== 'video');
      assert.deepStrictEqual(Array.from(result, item => item.src), wanted.map(entry => entry.src));
      assert.deepStrictEqual(openedTiles, [1], 'first photo should open rather than the inline first video');
      assert.strictEqual(result.albumSummary.expected, 11, 'chat-wide total of 13 must not become album size');
      assert.strictEqual(result.albumSummary.observed, 11);
      assert.strictEqual(result.albumSummary.captured, wanted.length);
      assert.strictEqual(result.albumSummary.skipped, includeVideos ? 0 : 3);
      assert.strictEqual(result.albumSummary.complete, true);
      assert.strictEqual(fixture.isClosed(), true);
      assert.strictEqual(app.findMediaGalleryViewer(), null);
      assert(document.body.contains(message.element));
      assert(!fixture.visited.some(src => src.includes('unrelated')), 'must never navigate outside the album');
      assert.deepStrictEqual(persisted.map(item => item.src), wanted.map(entry => entry.src));
      for (const kind of ['image', 'video']) {
        const items = Array.from(result).filter(item => item.kind === kind);
        assert.deepStrictEqual(items.map(item => item.index), items.map((_, index) => index));
      }
      for (const item of result) {
        assert.strictEqual(item.blob, fixture.blobs.get(item.src));
        assert.strictEqual(item.stableAttachmentId, entries.find(entry => entry.src === item.src).id);
        assert.strictEqual(item.albumPosition, entries.findIndex(entry => entry.src === item.src));
      }
      assert.strictEqual(message.albumManifest.complete, true);
      assert(message.albumManifest.items.every(item => !item.blob), 'manifest must not retain Blob copies');
      assert.deepStrictEqual(Array.from(message.albumManifest.items, item => item.src), wanted.map(entry => entry.src));
    });
  }

  await test('gallery fetch failures retain exact descriptors, incomplete summary, and closure', async () => {
    const failed = ['blob:album-4', 'blob:album-6'];
    const fixture = albumFixture({ failSources: failed });
    const result = await fixture.app.captureExpandedAlbumMedia(fixture.message);
    assert.strictEqual(result.length, 11, 'failed items must retain descriptors');
    assert.deepStrictEqual(Array.from(result, item => item.src), fixture.entries.map(entry => entry.src));
    assert.strictEqual(result.albumSummary.expected, 11);
    assert.strictEqual(result.albumSummary.observed, 11);
    assert.strictEqual(result.albumSummary.captured, 9);
    assert.strictEqual(result.albumSummary.complete, false);
    assert.deepStrictEqual(Array.from(result).filter(item => item.captureError).map(item => item.src), failed);
    assert.deepStrictEqual(Array.from(result).filter(item => item.kind === 'video').map(item => item.index), [0, 1, 2]);
    assert.strictEqual(fixture.persisted.length, 9);
    assert(fixture.persisted.every(item => !failed.includes(item.src)));
    assert.strictEqual(fixture.message.albumManifest.complete, false);
    assert.strictEqual(fixture.isClosed(), true);
    assert(!fixture.requested.some(src => src.includes('unrelated')));
  });

  await test('blocked gallery navigation reports incomplete traversal and closes viewer', async () => {
    const fixture = albumFixture({ stopAfter: 5 });
    const result = await fixture.app.captureExpandedAlbumMedia(fixture.message);
    assert.strictEqual(result.albumSummary.expected, 11);
    assert.strictEqual(result.albumSummary.observed, 6);
    assert.strictEqual(result.albumSummary.complete, false);
    assert.strictEqual(result.albumSummary.reason, 'navigation-incomplete');
    assert.deepStrictEqual(Array.from(result, item => item.src), fixture.entries.slice(0, 6).map(item => item.src));
    assert.strictEqual(fixture.isClosed(), true);
    assert(!fixture.requested.some(src => src.includes('unrelated')));
  });

  await test('two distinct PDF cards with identical filenames remain separate', () => {
    const { app, document } = harness('<div id="message">' + ['first', 'second'].map(id =>
      '<div data-testid="document-message" data-attachment-id="' + id + '"><span title="report.pdf">report.pdf</span><span data-icon="document-pdf"></span></div>').join('') + '</div>');
    const items = app.extractMediaFromElement(document.getElementById('message'));
    assert.strictEqual(items.length, 2);
    assert.notStrictEqual(items[0].stableAttachmentId, items[1].stableAttachmentId);
  });

  await test('ZIP preserves 11 album originals and PDF bytes after offscreen cache reload', async () => {
    const { app, document, message, entries, blobs } = albumFixture();
    app.chatId = 'fixture-chat';
    document.body.insertAdjacentHTML('beforeend', documentMarkup());
    document.querySelector('[data-testid="quoted-message"]').remove();
    const pdfMessage = { messageId: 'pdf-message', element: document.getElementById('message'), sender: 'Sender', timestamp: '14:01', text: '' };
    Object.assign(message, { sender: 'Sender', timestamp: '14:00', text: '' });
    const originalPdf = new Blob(['%PDF-1.4\noriginal received file\n%%EOF'], { type: 'application/pdf' });
    const records = new Map();
    app.getPersistentMediaForMessage = async target => Array.from(records.values()).filter(record => record.messageId === target.messageId);
    app.persistMediaAsset = async (target, media, blob) => {
      const key = target.messageId + '|' + app.getPersistentMediaSlot(media, media.role, media.index);
      const record = { ...media, source: media.src, blob, key, messageId: target.messageId, updatedAt: Date.now() };
      records.set(key, record); return record;
    };
    const originalFetch = app.fetchMediaBlob;
    app.fetchMediaBlob = async media => media.blob || originalFetch(media);
    app.beginAttachmentCapture = async () => true;
    let resolveDownload;
    app.requestCapturedAttachmentBlob = async () => new Promise(resolve => { resolveDownload = resolve; });
    document.getElementById('download').addEventListener('click', () => resolveDownload({ blob: originalPdf, mimeType: originalPdf.type }));
    app.showExportProgress = app.showNotification = () => {};
    app.getMessageCoverage = () => null;
    app.getExportFilePrefix = () => 'archive';
    let archive;
    app.downloadBlob = blob => { archive = blob; };
    const messages = [message, pdfMessage];
    async function verifyArchive() {
      const zip = await JSZip.loadAsync(await archive.arrayBuffer());
      const paths = Object.keys(zip.files).filter(path => path.startsWith('media/') && !zip.files[path].dir);
      assert.strictEqual(paths.length, 12, '11 originals plus PDF without duplicate previews');
      const manifest = JSON.parse(await zip.file('attachments.json').async('string'));
      const album = manifest.find(item => item.messageId === 'id:album-message');
      assert.strictEqual(album.album.saved, 11);
      assert.strictEqual(album.album.complete, true);
      assert.strictEqual(album.saved.length, 11);
      for (const asset of album.saved) {
        const entry = entries[asset.albumPosition];
        const actual = await zip.file(asset.filename).async('uint8array');
        assert.deepStrictEqual(Buffer.from(actual), Buffer.from(await blobs.get(entry.src).arrayBuffer()));
      }
      const pdf = paths.find(path => path.endsWith('.pdf'));
      assert(pdf);
      assert.deepStrictEqual(Buffer.from(await zip.file(pdf).async('uint8array')), Buffer.from(await originalPdf.arrayBuffer()));
      const html = await zip.file('index.html').async('string');
      assert(html.includes(encodeURIComponent(pdf.slice(6))));
      assert(!html.includes('print-report'));
    }
    const result = await app.exportHtmlArchive(messages);
    assert.strictEqual(result.incompleteAlbums, 0);
    assert.strictEqual(result.unavailableAttachments, 0);
    assert.strictEqual(result.unavailableVideos, 0);
    await verifyArchive();
    const cached = messages.map(item => ({ ...item, element: undefined, media: [] }));
    document.body.innerHTML = '';
    const restored = await app.exportHtmlArchive(cached);
    assert.strictEqual(restored.incompleteAlbums, 0);
    assert.strictEqual(restored.unavailableAttachments, 0);
    assert.strictEqual(restored.unavailableVideos, 0);
    await verifyArchive();
  });

  await test('video fallback targets the active stage and visible toolbar instead of hidden old videos', async () => {
    const { app, document } = harness('<div id="message"></div><div id="viewer" data-testid="media-viewer" data-rect="0,0,1400,900">' +
      '<div hidden data-testid="video-content" data-rect="0,0,1300,850"><video src="blob:wrong" data-rect="0,0,1300,850"></video><button id="wrong-download"><span data-icon="download"></span></button></div>' +
      '<div id="active-stage" data-testid="video-content" data-media-id="wanted" data-rect="100,100,800,600"><video src="blob:stale-wanted" data-rect="100,100,800,600"></video><span data-testid="media-play"></span></div>' +
      '<button id="toolbar-download"><span data-icon="download"></span></button></div>');
    app.videoBlobCache = new Map();
    app.getPersistentMediaForMessage = async () => [];
    app.fetchMediaBlob = async () => { throw new Error('unavailable direct stream'); };
    let wrongClicks = 0, wantedClicks = 0;
    document.getElementById('wrong-download').addEventListener('click', () => wrongClicks++);
    document.getElementById('toolbar-download').addEventListener('click', () => wantedClicks++);
    const original = new Blob(['wanted video'.repeat(30)], { type: 'video/mp4' });
    app.requestCapturedVideoBlob = async (_key, _urls, timeout) => timeout === 8000 ? { blob: original, src: 'blob:downloaded-wanted' } : null;
    app.retainCapturedVideo = async (_message, captured) => captured;
    const result = await app.captureVideoForMessage({ messageId: 'message', element: document.getElementById('message') },
      [{ kind: 'video', src: 'blob:stale-wanted', stableAttachmentId: 'wanted', index: 0 }], 0, document.getElementById('viewer'));
    assert.strictEqual(result.blob, original);
    assert.strictEqual(wantedClicks, 1);
    assert.strictEqual(wrongClicks, 0);
  });

  await test('failed local rewind keeps the reachable album item instead of discarding all', async () => {
    const fixture = albumFixture();
    fixture.app.moveMediaGallery = async viewer => ({ moved: false, viewer });
    const result = await fixture.app.captureExpandedAlbumMedia(fixture.message);
    assert.strictEqual(result.length, 1, 'the clicked album item must still be exported');
    assert.strictEqual(result[0].src, 'blob:album-1');
    assert.strictEqual(result.albumSummary.complete, false);
    assert(['album-start-unavailable', 'navigation-incomplete'].includes(result.albumSummary.reason));
    assert.strictEqual(fixture.persisted.length, 1);
    assert(!fixture.requested.some(src => src.includes('unrelated')));
    assert(fixture.isClosed());
  });

  await test('unmarked outgoing PDF card exports the file, never its page thumbnail', () => {
    const { app, document } = harness('<div id="message">' +
      '<div id="card" role="button" tabindex="0" title="Download Product Software User Manual V6.5.pdf">' +
        '<div style="background-image:url(\'data:image/jpeg;base64,/9j/4AAQ\')"></div>' +
        '<span title="Product Software User Manual V6.5.pdf">Product Software User Manual V6.5.pdf</span>' +
        '<span>282页 · PDF · 16 MB</span>' +
      '</div></div>');
    const root = document.getElementById('message');
    const cards = app.getDownloadableAttachmentCards(root);
    assert.strictEqual(cards.length, 1);
    assert.strictEqual(cards[0].filename, 'Product Software User Manual V6.5.pdf');
    assert.strictEqual(cards[0].mimeType, 'application/pdf');
    assert.strictEqual(cards[0].kind, 'file');
    assert.strictEqual(cards[0].node, document.getElementById('card'));
    const media = app.extractMediaFromElement(root);
    assert.strictEqual(media.length, 1, 'the PDF page preview must not be exported as an image');
    assert.strictEqual(media[0].kind, 'file');
    assert.strictEqual(media[0].filename, cards[0].filename);
    assert.strictEqual(app.getMediaHint(root), 'file');
  });

  await test('two unmarked PDF cards with the same filename stay distinct and capture the right one', async () => {
    const filename = 'report.pdf';
    const { app, document } = harness('<div id="message">' +
      ['first', 'second'].map(id =>
        '<div data-testid="document-message" data-attachment-id="' + id + '" role="button" tabindex="0">' +
          '<div style="background-image:url(\'data:image/jpeg;base64,/9j/4AAQ\')"></div>' +
          '<span title="' + filename + '">' + filename + '</span>' +
          '<button id="download-' + id + '"><span data-icon="download"></span></button>' +
        '</div>').join('') + '</div>');
    const root = document.getElementById('message');
    const cards = app.getDownloadableAttachmentCards(root);
    assert.strictEqual(cards.length, 2);
    assert.deepStrictEqual(Array.from(cards, card => card.documentIndex), [0, 1]);
    assert.notStrictEqual(cards[0].attachmentKey, cards[1].attachmentKey);
    const media = app.extractMediaFromElement(root);
    assert.strictEqual(media.length, 2);
    const clicked = [];
    for (const id of ['first', 'second']) {
      document.getElementById('download-' + id).addEventListener('click', () => clicked.push(id));
    }
    app.fetchMediaBlob = async () => { throw new Error('no direct URL'); };
    app.getPersistentMessageKey = () => 'chat|message';
    app.beginAttachmentCapture = async () => true;
    app.requestCapturedAttachmentBlob = async () => ({
      blob: new Blob(['%PDF-1.7\n' + ' '.repeat(300)], { type: 'application/pdf' }), src: 'blob:captured'
    });
    app.showExportProgress = () => {};
    const captured = await app.captureAttachmentForMessage({ element: root }, media[1]);
    assert.deepStrictEqual(clicked, ['second'], 'capture must click the second card, not the first');
    assert.strictEqual(captured.filename, filename);
  });

  console.log(passed + ' attachment DOM tests passed; ' + failures.length + ' failed');
  if (failures.length) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
