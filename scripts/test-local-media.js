const assert = require('assert');
const nodeCrypto = require('crypto');
const fs = require('fs');
const vm = require('vm');

function encryptWhatsAppMedia(plain, mediaKey, info = 'WhatsApp Video Keys') {
  const expanded = Buffer.from(nodeCrypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from(info), 112));
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);
  const cipher = nodeCrypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = nodeCrypto.createHmac('sha256', macKey)
    .update(Buffer.concat([iv, ciphertext]))
    .digest()
    .subarray(0, 10);
  return Buffer.concat([ciphertext, mac]);
}

(async () => {
  const policy = await import('../src/media-policy.mjs');
  const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');
  const start = source.indexOf('class WhatsAppAI');
  const end = source.indexOf('// Listen for messages from popup');
  assert(start >= 0 && end > start, 'Unable to locate WhatsAppAI class');

  function createHarness() {
    const context = vm.createContext({
      console,
      Blob,
      Element: class Element {},
      document: { documentElement: { lang: 'en' }, querySelector: () => null, contains: () => true },
      window: { postMessage() {}, addEventListener() {} },
      location: { origin: 'https://web.whatsapp.com' },
      MEDIA_CONTENT_SOURCE: 'whatsapp-ai-content',
      MEDIA_HOOK_SOURCE: 'whatsapp-ai-media-hook',
      inferAttachmentKind: policy.inferAttachmentKind,
      chooseBestAttachmentRenditions: policy.chooseBestAttachmentRenditions,
      safeAttachmentFilename: policy.safeAttachmentFilename,
      t: key => key,
      setTimeout,
      clearTimeout,
      AbortController,
      TextEncoder,
      atob,
      btoa,
      crypto: require('crypto').webcrypto,
      MEDIA_CACHE_MAX_ASSET_BYTES: 128 * 1024 * 1024,
      MEDIA_CACHE_TOTAL_BUDGET_BYTES: 256 * 1024 * 1024,
      indexedDB: {}
    });
    vm.runInContext(source.slice(start, end) + '; globalThis.WhatsAppAI = WhatsAppAI;', context);
    const app = Object.create(context.WhatsAppAI.prototype);
    app.mediaAttachmentKeys = new WeakMap();
    app.mediaAttachmentSequence = 0;
    app.videoCaptureSequence = 0;
    app.messageCache = new Map();
    app.chatId = 'id:120363000000000000@g.us';
    app.whatsappRecordCache = new Map();
    app.whatsappAlbumCache = new Map();
    app.whatsappMediaCachePromise = null;
    app.whatsappDecryptedMediaCache = new Map();
    app.whatsappModelDbDisabled = false;
    app.sleep = async () => {};
    return { app, context };
  }

  function fakeCache(entries) {
    const store = new Map(entries);
    const cache = {
      async match(key) {
        const url = typeof key === 'string' ? key : key?.url;
        const blob = store.get(url);
        return blob ? { blob: async () => blob } : undefined;
      },
      async keys() {
        return Array.from(store.keys()).map(url => ({ url }));
      }
    };
    return {
      cache,
      caches: {
        async keys() { return ['lru-media-array-buffer-cache']; },
        async open(name) { assert.strictEqual(name, 'lru-media-array-buffer-cache'); return cache; }
      }
    };
  }

  let passed = 0;
  function test(name, run) {
    try { run(); passed++; console.log('PASS ' + name); }
    catch (error) { console.error('FAIL ' + name + '\n' + error.stack); process.exitCode = 1; }
  }
  async function asyncTest(name, run) {
    try { await run(); passed++; console.log('PASS ' + name); }
    catch (error) { console.error('FAIL ' + name + '\n' + error.stack); process.exitCode = 1; }
  }

  test('file names are parsed from a free-form line without metadata suffixes', () => {
    const { app } = createHarness();
    assert.strictEqual(app.extractAttachmentFilename(['3 pages · 2 MB · PDF']), '');
    assert.strictEqual(app.extractAttachmentFilename(['Rapport numérisé.pdf3 pages · 2 MB · PDF']), 'Rapport numérisé.pdf');
    assert.strictEqual(app.extractAttachmentFilename(['Company_Information_Form_EN_FR.docx']), 'Company_Information_Form_EN_FR.docx');
    assert.strictEqual(app.getMimeTypeFromFilename('Manual.PDF'), 'application/pdf');
    assert.strictEqual(app.getMimeTypeFromFilename('report.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  });

  await asyncTest('document metadata becomes an authoritative file item', async () => {
    const { app } = createHarness();
    app.getWhatsAppMessageRecord = async () => ({
      id: 'false_120363000000000000@g.us_3A0000000000000001_12345678901234@lid',
      type: 'document', filename: 'Rapport numérisé.pdf', mimetype: 'application/pdf',
      filehash: 'dGVzdC1maWxlaGFzaCsvYXR0YWNobWVudD0=', size: 966863
    });
    const local = await app.getWhatsAppLocalMedia({ messageId: '3A0000000000000001', mediaHint: 'image' });
    assert.strictEqual(local.authoritative, true);
    assert.strictEqual(local.items.length, 1);
    assert.strictEqual(local.items[0].kind, 'file');
    assert.strictEqual(local.items[0].filename, 'Rapport numérisé.pdf');
    assert.strictEqual(local.items[0].mimeType, 'application/pdf');
    assert.strictEqual(local.items[0].localFilehash, 'dGVzdC1maWxlaGFzaCsvYXR0YWNobWVudD0=');
  });

  await asyncTest('authoritative document drops the PDF thumbnail image from export', async () => {
    const { app } = createHarness();
    app.getPersistentMediaForMessage = async () => [];
    app.getLiveMediaItems = () => [{
      kind: 'image', src: 'data:image/jpeg;base64,thumb', role: 'attachment', index: 0,
      attachmentKey: 'dom:thumbnail'
    }, {
      kind: 'image', src: 'data:image/jpeg;base64,quoted', role: 'quoted', index: 0,
      attachmentKey: 'dom:quoted'
    }];
    app.getWhatsAppLocalMedia = async () => ({
      authoritative: true, kind: 'file', mediaHint: 'file',
      items: [{ kind: 'file', role: 'attachment', index: 0, filename: 'manual.pdf', mimeType: 'application/pdf',
        src: 'whatsapp-cache:hash', localFilehash: 'hash', stableAttachmentId: 'wa:hash', attachmentKey: 'wa:hash' }]
    });
    const items = await app.getExportMediaItems({ messageId: 'pdf-1', mediaHint: 'image' });
    assert.deepStrictEqual(Array.from(items, item => item.kind), ['file', 'image']);
    assert.strictEqual(items[0].filename, 'manual.pdf');
    assert.strictEqual(items[1].role, 'quoted', 'quoted previews must survive an authoritative document');
  });

  await asyncTest('single image/video is authoritative when cached or directly downloadable', async () => {
    const { app } = createHarness();
    app.getWhatsAppMessageRecord = async () => ({
      type: 'image', filehash: 'image-hash', mimetype: 'image/jpeg', size: 12345
    });
    app.hasWhatsAppCachedMedia = async hash => { assert.strictEqual(hash, 'image-hash'); return true; };
    const cached = await app.getWhatsAppLocalMedia({ messageId: 'image-1', mediaHint: 'image' });
    assert.strictEqual(cached.authoritative, true);
    assert.strictEqual(cached.items.length, 1);
    assert.strictEqual(cached.items[0].kind, 'image');
    assert.strictEqual(cached.items[0].blob, undefined, 'body must be read lazily by collectMediaAssets');
    app.hasWhatsAppCachedMedia = async () => false;
    app.getWhatsAppMessageRecord = async () => ({
      type: 'image', filehash: 'image-hash', mimetype: 'image/jpeg', size: 12345,
      mediaKey: 'media-key', directPath: '/v/direct.enc'
    });
    const downloadable = await app.getWhatsAppLocalMedia({ messageId: 'image-2', mediaHint: 'image' });
    assert.strictEqual(downloadable.authoritative, true,
      'a signed CDN URL plus media key is enough to recover an evicted original');
    app.getWhatsAppMessageRecord = async () => ({
      type: 'image', filehash: 'image-hash', mimetype: 'image/jpeg', size: 12345
    });
    const evicted = await app.getWhatsAppLocalMedia({ messageId: 'image-3', mediaHint: 'image' });
    assert.strictEqual(evicted.authoritative, false);
    assert.strictEqual(evicted.items.length, 0);
  });

  await asyncTest('album metadata exposes every hidden member with per-kind indexes', async () => {
    const { app } = createHarness();
    app.getWhatsAppMessageRecord = async () => ({ id: 'parent', type: 'album' });
    app.hasWhatsAppCachedMedia = async () => true;
    app.getWhatsAppAlbumMembers = async () => [
      { id: 'a', type: 'image', filehash: 'hash-a', mimetype: 'image/jpeg', size: 10, t: 1 },
      { id: 'b', type: 'video', filehash: 'hash-b', mimetype: 'video/mp4', size: 20, t: 2 },
      { id: 'c', type: 'image', filehash: 'hash-c', mimetype: 'image/jpeg', size: 30, t: 3 }
    ];
    const local = await app.getWhatsAppLocalMedia({ messageId: 'album-1', mediaHint: 'video' });
    assert.strictEqual(local.kind, 'album');
    assert.strictEqual(local.authoritative, true);
    assert.deepStrictEqual(Array.from(local.items, item => item.kind + ':' + item.index), ['image:0', 'video:0', 'image:1']);
    assert.deepStrictEqual(Array.from(local.items, item => item.albumPosition), [0, 1, 2]);
    assert.strictEqual(local.albumSummary.expected, 3);
    assert.strictEqual(local.albumSummary.saved, undefined);
    app.hasWhatsAppCachedMedia = async () => false;
    assert.strictEqual(await app.getWhatsAppLocalMedia({ messageId: 'album-1', mediaHint: 'video' }), null,
      'an album with no cached originals and no media keys must fall back to the rendered gallery');
    app.getWhatsAppAlbumMembers = async () => [
      { id: 'a', type: 'image', filehash: 'hash-a', mimetype: 'image/jpeg', size: 10, t: 1,
        mediaKey: 'key-a', directPath: '/v/a.enc' },
      { id: 'b', type: 'video', filehash: 'hash-b', mimetype: 'video/mp4', size: 20, t: 2,
        mediaKey: 'key-b', deprecatedMms3Url: 'https://mmg.whatsapp.net/v/b.enc' }
    ];
    const downloadable = await app.getWhatsAppLocalMedia({ messageId: 'album-2', mediaHint: 'video' });
    assert.strictEqual(downloadable.authoritative, true,
      'album members with signed CDN URLs can be recovered even when the decrypted cache is empty');
    assert.strictEqual(downloadable.items.length, 2);
  });

  await asyncTest('decrypted cache lookup uses the file hash URL and restores the MIME type', async () => {
    const { app, context } = createHarness();
    const filehash = 'dGVzdC1maWxlaGFzaCsvYXR0YWNobWVudD0=';
    const expected = 'https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_' + encodeURIComponent(filehash);
    const blob = new Blob([Buffer.from('%PDF-1.3\noriginal')], { type: '' });
    const fake = fakeCache([[expected, blob]]);
    context.caches = fake.caches;
    app.whatsappMediaCachePromise = null;
    const result = await app.readWhatsAppCachedMedia(filehash, 'application/pdf');
    assert(result instanceof Blob);
    assert.strictEqual(result.type, 'application/pdf');
    assert.strictEqual(await result.text(), '%PDF-1.3\noriginal');
  });

  await asyncTest('decrypted cache lookup tolerates differently escaped legacy keys', async () => {
    const { app, context } = createHarness();
    const filehash = 'a+b/c=';
    const legacyUrl = 'https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_' + filehash;
    const blob = new Blob([Buffer.from('%PDF-1.7\nlegacy')], { type: 'application/pdf' });
    const fake = fakeCache([[legacyUrl, blob]]);
    context.caches = fake.caches;
    app.whatsappMediaCachePromise = null;
    const result = await app.readWhatsAppCachedMedia(filehash, 'application/pdf');
    assert(result instanceof Blob);
    assert.strictEqual(result.type, 'application/pdf');
  });

  await asyncTest('fetchMediaBlob prefers the decrypted WhatsApp cache for local files', async () => {
    const { app } = createHarness();
    const original = new Blob([Buffer.from('%PDF-1.4\nfrom cache')], { type: 'application/pdf' });
    app.readWhatsAppCachedMedia = async (hash, mimeType) => {
      assert.strictEqual(hash, 'hash');
      assert.strictEqual(mimeType, 'application/pdf');
      return original;
    };
    const result = await app.fetchMediaBlob({
      kind: 'file', filename: 'cached.pdf', mimeType: 'application/pdf',
      localFilehash: 'hash', src: 'whatsapp-cache:hash'
    });
    assert.strictEqual(result, original);
  });

  await asyncTest('direct CDN download decrypts WhatsApp media and verifies hashes', async () => {
    const { app, context } = createHarness();
    const plain = Buffer.alloc(512, 7);
    const mediaKey = nodeCrypto.randomBytes(32);
    const encrypted = encryptWhatsAppMedia(plain, mediaKey);
    const media = {
      kind: 'video', mimeType: 'video/mp4',
      localMediaKey: mediaKey.toString('base64'),
      localMmsUrl: 'https://mmg.whatsapp.net/v/test.enc?mms3=true',
      localFilehash: nodeCrypto.createHash('sha256').update(plain).digest('base64'),
      localEncFilehash: nodeCrypto.createHash('sha256').update(encrypted).digest('base64'),
      localSize: plain.length,
      src: 'whatsapp-cache:test'
    };
    context.fetch = async url => {
      assert.strictEqual(url, media.localMmsUrl);
      return {
        ok: true,
        headers: { get: name => name === 'content-length' ? String(encrypted.length) : null },
        arrayBuffer: async () => encrypted.buffer.slice(encrypted.byteOffset, encrypted.byteOffset + encrypted.byteLength)
      };
    };
    const blob = await app.downloadWhatsAppMediaDirect(media);
    assert(blob instanceof Blob);
    assert.strictEqual(blob.size, plain.length);
    assert.strictEqual(blob.type, 'video/mp4');
    assert.deepStrictEqual(Buffer.from(await blob.arrayBuffer()), plain);
  });

  await asyncTest('a tampered encrypted payload or wrong media key is rejected', async () => {
    const { app, context } = createHarness();
    const plain = Buffer.alloc(512, 9);
    const mediaKey = nodeCrypto.randomBytes(32);
    const encrypted = encryptWhatsAppMedia(plain, mediaKey);
    const tampered = Buffer.from(encrypted);
    tampered[20] ^= 0xff;
    const media = {
      kind: 'video', mimeType: 'video/mp4',
      localMediaKey: mediaKey.toString('base64'),
      localMmsUrl: 'https://mmg.whatsapp.net/v/bad.enc',
      localFilehash: nodeCrypto.createHash('sha256').update(plain).digest('base64'),
      localEncFilehash: nodeCrypto.createHash('sha256').update(encrypted).digest('base64'),
      localSize: plain.length
    };
    context.fetch = async () => ({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: async () => tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength)
    });
    assert.strictEqual(await app.downloadWhatsAppMediaDirect(media), null);
    app.whatsappDecryptedMediaCache.clear();
    media.localEncFilehash = '';
    media.localFilehash = '';
    context.fetch = async () => ({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: async () => encrypted.buffer.slice(encrypted.byteOffset, encrypted.byteOffset + encrypted.byteLength)
    });
    media.localMediaKey = nodeCrypto.randomBytes(32).toString('base64');
    assert.strictEqual(await app.downloadWhatsAppMediaDirect(media), null);
  });

  await asyncTest('fetchMediaBlob falls back to the signed CDN original', async () => {
    const { app } = createHarness();
    const blob = new Blob([Buffer.alloc(512, 3)], { type: 'video/mp4' });
    app.downloadWhatsAppMediaDirect = async media => {
      assert.strictEqual(media.localMmsUrl, 'https://mmg.whatsapp.net/v/fallback.enc');
      return blob;
    };
    const result = await app.fetchMediaBlob({
      kind: 'video', mimeType: 'video/mp4', localMediaKey: 'key',
      localMmsUrl: 'https://mmg.whatsapp.net/v/fallback.enc', src: 'whatsapp-cache:test'
    });
    assert.strictEqual(result, blob);
  });

  await asyncTest('collectMediaAssets exports every locally described album item', async () => {
    const { app } = createHarness();
    const local = {
      authoritative: true, kind: 'album', mediaHint: 'image',
      items: [
        { kind: 'image', role: 'attachment', index: 0, albumPosition: 0, isAlbumItem: true, localFilehash: 'h0',
          src: 'whatsapp-cache:h0', mimeType: 'image/jpeg', filename: '', attachmentKey: 'wa:h0', stableAttachmentId: 'wa:h0' },
        { kind: 'image', role: 'attachment', index: 1, albumPosition: 1, isAlbumItem: true, localFilehash: 'h1',
          src: 'whatsapp-cache:h1', mimeType: 'image/jpeg', filename: '', attachmentKey: 'wa:h1', stableAttachmentId: 'wa:h1' },
        { kind: 'video', role: 'attachment', index: 0, albumPosition: 2, isAlbumItem: true, localFilehash: 'h2',
          src: 'whatsapp-cache:h2', mimeType: 'video/mp4', filename: '', attachmentKey: 'wa:h2', stableAttachmentId: 'wa:h2' }
      ],
      albumSummary: { expected: 3, observed: 3, complete: false, reason: '', source: 'indexeddb' }
    };
    app.getWhatsAppLocalMedia = async () => local;
    app.getPersistentMediaForMessage = async () => [];
    app.fetchMediaBlob = async media => new Blob([Buffer.alloc(256, 7)], { type: media.kind === 'video' ? 'video/mp4' : 'image/jpeg' });
    app.persistMediaAsset = async () => null;
    app.captureExpandedAlbumMedia = async () => { throw new Error('album viewer must not open when metadata is authoritative'); };
    app.createMessageId = message => message.messageId;
    const message = { messageId: 'album-1', mediaHint: 'image', element: null };
    const result = await app.collectMediaAssets([message], { includeVideos: true, includeOther: true });
    assert.strictEqual(result.assets.length, 3);
    assert.strictEqual(result.unavailableAttachments, 0);
    assert.strictEqual(result.unavailableVideos, 0);
    assert.strictEqual(result.incompleteAlbums, 0);
    assert.strictEqual(result.albumStatusByMessage.get('album-1').complete, true);
    assert.strictEqual(message.exportMedia.length, 3);
    assert(message.exportMedia.every(item => item.localFilehash));
  });

  await asyncTest('IndexedDB message lookup uses the chat JID and stanza prefix', async () => {
    const { app, context } = createHarness();
    const records = [{
      id: 'false_120363000000000000@g.us_3A0000000000000001_12345678901234@lid',
      type: 'document', filename: 'Rapport numérisé.pdf', mimetype: 'application/pdf', filehash: 'hash'
    }];
    const store = {
      get(key) { return request(records.find(record => record.id === key) || null); },
      getAll(range) {
        return request(records.filter(record => record.id >= range.lower && record.id < range.upper));
      }
    };
    const database = {
      objectStoreNames: { contains: name => name === 'message' },
      transaction: () => ({ objectStore: () => store }),
      close() {}
    };
    function request(value) {
      const req = {};
      queueMicrotask(() => { req.result = value; req.onsuccess?.(); });
      return req;
    }
    context.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
    context.indexedDB = {
      databases: async () => [{ name: 'model-storage' }],
      open() {
        const req = {};
        queueMicrotask(() => { req.result = database; req.onsuccess?.(); });
        return req;
      }
    };
    app.whatsappModelDb = null;
    app.whatsappModelDbPromise = null;
    app.whatsappModelDbDisabled = false;
    const record = await app.findWhatsAppMessageRecord({ messageId: '3A0000000000000001', type: 'incoming' });
    assert(record);
    assert.strictEqual(record.filename, 'Rapport numérisé.pdf');
  });

  console.log(passed + ' local media tests passed' + (process.exitCode ? ' with failures' : ''));
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
