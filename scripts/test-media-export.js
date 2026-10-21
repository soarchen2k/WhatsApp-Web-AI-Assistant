const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

(async () => {
  const policy = await import('../src/media-policy.mjs');
  assert.strictEqual(policy.inferAttachmentKind({ mimeType: 'application/pdf' }), 'file');
  assert.strictEqual(policy.inferAttachmentKind({ filename: 'report.docx' }), 'file');
  assert.strictEqual(policy.inferAttachmentKind({ mimeType: 'audio/ogg' }), 'audio');
  assert.strictEqual(policy.inferAttachmentKind({ mimeType: 'video/quicktime' }), 'video');
  assert.strictEqual(policy.inferAttachmentKind({ src: 'blob:https://web.whatsapp.com/id', context: 'document attachment' }), 'file');
  assert.strictEqual(policy.safeAttachmentFilename('../report:final', 'attachment-1', 'application/pdf'), 'report_final.pdf');
  assert.strictEqual(policy.safeAttachmentFilename('clip', 'attachment-2', 'video/quicktime'), 'clip.mov');

  const preview = { kind: 'image', role: 'attachment', attachmentKey: 'dom:tile-a', renditionGroupId: 'image:index:0', blob: new Blob([new Uint8Array(2_000)]) };
  const original = { kind: 'image', role: 'attachment', attachmentKey: 'gallery:tile-a', renditionGroupId: 'image:index:0', blob: new Blob([new Uint8Array(30_000)]) };
  const albumMember = { kind: 'image', role: 'attachment', attachmentKey: 'dom:tile-b', renditionGroupId: 'image:index:1', blob: new Blob([new Uint8Array(1_500)]) };
  const renditionResult = policy.chooseBestAttachmentRenditions([preview, albumMember, original]);
  assert.deepStrictEqual(renditionResult, [albumMember, original]);

  const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');
  const classStart = source.indexOf('class WhatsAppAI');
  const classEnd = source.indexOf('// Listen for messages from popup');
  assert(classStart >= 0 && classEnd > classStart, 'Unable to locate WhatsAppAI class');
  class Element {
    matches() { return false; }
    querySelector() { return new Element(); }
    querySelectorAll() { return []; }
  }
  const context = vm.createContext({
    console: { debug() {}, warn() {}, error: console.error },
    Blob,
    Element,
    chooseBestAttachmentRenditions: policy.chooseBestAttachmentRenditions,
    inferAttachmentKind: policy.inferAttachmentKind,
    safeAttachmentFilename: policy.safeAttachmentFilename,
    document: { documentElement: { lang: 'en' }, querySelector: () => null, contains: () => true },
    window: { postMessage() {} },
    location: { origin: 'https://web.whatsapp.com' },
    MEDIA_CONTENT_SOURCE: 'whatsapp-ai-content',
    t: key => key
  });
  vm.runInContext(source.slice(classStart, classEnd) + '; globalThis.WhatsAppAI = WhatsAppAI;', context);
  const prototype = context.WhatsAppAI.prototype;
  assert.strictEqual(prototype.getMediaExtension.call({}, 'image/avif', 'image'), 'avif');
  assert.strictEqual(prototype.getMediaExtension.call({}, 'image/heic', 'image'), 'heic');
  assert.strictEqual(prototype.getMediaExtension.call({}, 'image/bmp', 'image'), 'bmp');
  assert.strictEqual(prototype.getMediaExtension.call({}, 'image/bmp', 'image', 'picture.jpg'), 'bmp');


  // Real selector and traversal scenarios live in test-attachment-dom.js.

  const liveGrouping = Object.create(prototype);
  liveGrouping.getMediaForMessage = () => [
    { kind: 'image', src: 'blob:poster', attachmentKey: 'dom:poster', isVideoPoster: true },
    { kind: 'image', src: 'blob:thumb', attachmentKey: 'dom:photo-a' },
    { kind: 'image', src: 'blob:full', attachmentKey: 'dom:photo-a' },
    { kind: 'image', src: 'blob:other', attachmentKey: 'dom:photo-b' }
  ];
  liveGrouping.getQuotedMediaForMessage = () => [];
  const groupedLiveMedia = prototype.getLiveMediaItems.call(liveGrouping, {});
  assert.strictEqual(groupedLiveMedia[0].renditionGroupId, 'video-poster:index:0');
  assert.strictEqual(groupedLiveMedia[1].renditionGroupId, groupedLiveMedia[2].renditionGroupId);
  assert.strictEqual(groupedLiveMedia[1].renditionGroupId, 'image:index:0');
  assert.notStrictEqual(groupedLiveMedia[2].renditionGroupId, groupedLiveMedia[3].renditionGroupId);

  const mixedGalleryPositions = new Map([[0, 'image'], [1, 'video'], [2, 'image']]);
  const normalizedMixedGallery = prototype.normalizeGalleryMediaPositions.call(Object.create(prototype), [
    { kind: 'image', galleryPosition: 0 },
    { kind: 'video', galleryPosition: 1 },
    { kind: 'image', galleryPosition: 2 }
  ], mixedGalleryPositions, 3);
  assert.strictEqual(normalizedMixedGallery.map(item => `${item.kind}:${item.index}:${item.renditionGroupId}`).join(','),
    'image:0:image:index:0,video:0:video:index:0,image:1:image:index:1');
  const incompleteMixedGallery = prototype.normalizeGalleryMediaPositions.call(Object.create(prototype), [
    { kind: 'image', galleryPosition: 2, renditionGroupId: 'old-group' }
  ], new Map([[0, 'image'], [2, 'image']]), 3);
  assert.strictEqual(incompleteMixedGallery[0].renditionGroupId, '', 'incomplete gallery observations should not guess renditions');

  const getItems = Object.create(prototype);
  getItems.getPersistentMediaForMessage = async () => [{
    key: 'old', source: 'blob:old-item', kind: 'image', role: 'attachment', index: 0,
    blob: new Blob([new Uint8Array(300)])
  }];
  getItems.getLiveMediaItems = () => [{
    src: 'blob:new-item', kind: 'image', role: 'attachment', index: 0
  }];
  const persistentAndLive = await prototype.getExportMediaItems.call(getItems, { messageId: 'm1' });
  assert.strictEqual(persistentAndLive.length, 2, 'a reordered attachment must not be hidden by a reused index');

  getItems.getPersistentMediaForMessage = async () => [{
    key: 'audio-old', source: 'blob:old-audio', kind: 'audio', role: 'attachment', index: 0,
    filename: 'note.ogg', attachmentKey: 'dom:audio-1', blob: new Blob([new Uint8Array(300)])
  }];
  getItems.getLiveMediaItems = () => [{
    src: 'blob:new-audio', kind: 'audio', role: 'attachment', index: 0, filename: 'note.ogg', attachmentKey: 'dom:audio-2'
  }];
  const dedupedAudio = await prototype.getExportMediaItems.call(getItems, { messageId: 'm1' });
  assert.strictEqual(dedupedAudio.length, 1, 'persisted and refreshed non-image renditions should share their attachment key');

  getItems.getPersistentMediaForMessage = async () => [
    { key: 'audio-old', source: 'blob:old-audio', kind: 'audio', role: 'attachment', index: 0, attachmentKey: 'dom:audio-1', updatedAt: 1, blob: new Blob([new Uint8Array(300)]) },
    { key: 'audio-new', source: 'blob:new-audio', kind: 'audio', role: 'attachment', index: 0, attachmentKey: 'dom:audio-1', updatedAt: 2, blob: new Blob([new Uint8Array(350)]) }
  ];
  getItems.getLiveMediaItems = () => [];
  const dedupedPersistent = await prototype.getExportMediaItems.call(getItems, { messageId: 'm1' });
  assert.strictEqual(dedupedPersistent.length, 1, 'legacy and upgraded persistent slots should not duplicate an attachment');
  assert.strictEqual(dedupedPersistent[0].persistentKey, 'audio-new');

  const messageIdentity = Object.create(prototype);
  messageIdentity.chatId = 'chat-a';
  const oldAudioIdentity = prototype.getPersistentMediaIdentity.call(messageIdentity, {
    kind: 'audio', src: 'blob:old-audio', attachmentKey: 'dom:old-node'
  }, 0);
  const rerenderedAudioIdentity = prototype.getPersistentMediaIdentity.call(messageIdentity, {
    kind: 'audio', src: 'blob:new-audio', attachmentKey: 'dom:new-node'
  }, 0);
  assert.strictEqual(oldAudioIdentity, rerenderedAudioIdentity, 'node recreation should preserve non-image slot identity');
  const firstMessageKey = prototype.getPersistentMessageKey.call(messageIdentity, {
    timestamp: '10:15', sender: 'Alex', text: '', persistentMessageKey: 'chat-a|10:15|Alex|',
    media: [{ kind: 'image', src: 'blob:photo-a' }]
  });
  const secondMessageKey = prototype.getPersistentMessageKey.call(messageIdentity, {
    timestamp: '10:15', sender: 'Alex', text: '', media: [{ kind: 'image', src: 'blob:photo-b' }]
  });
  assert(firstMessageKey.includes('|fallback:v2:'), 'legacy content-only keys should be replaced');
  assert.notStrictEqual(firstMessageKey, secondMessageKey, 'media-only messages need distinct persistent keys');
  const rescannedMessage = { timestamp: '10:15', sender: 'Alex', text: '', media: [{
    kind: 'image', src: 'blob:photo-a', attachmentKey: 'dom:changed-order'
  }] };
  const originalScan = { timestamp: '10:15', sender: 'Alex', text: '', media: [{
    kind: 'image', src: 'blob:photo-a', attachmentKey: 'dom:old-order'
  }] };
  assert.strictEqual(prototype.createMessageId.call(messageIdentity, rescannedMessage), prototype.createMessageId.call(messageIdentity, originalScan),
    'DOM sequence changes should not change a message key when media source is stable');
  const cachedMediaOnly = { timestamp: '10:15', sender: 'Alex', text: '', media: [],
    mediaFingerprint: prototype.getMessageMediaFingerprint.call(messageIdentity, originalScan) };
  assert(prototype.areSameMessage.call(messageIdentity, cachedMediaOnly, rescannedMessage),
    'lightweight cached media fingerprints should bridge empty-media cache entries');

  const retryContext = Object.create(prototype);
  retryContext.videoBlobCache = new Map();
  retryContext.getVideoCacheKey = () => 'video-key';
  retryContext.getPersistentMediaForMessage = async () => [];
  retryContext.fetchMediaBlob = async () => { throw new Error('stale URL'); };
  const requestTimeouts = [];
  const videoBlob = new Blob([new Uint8Array(1_024)], { type: 'video/mp4' });
  retryContext.requestCapturedVideoBlob = async (_key, _urls, timeout) => {
    requestTimeouts.push(timeout);
    return timeout === 8000 ? { blob: videoBlob, src: 'blob:captured', mimeType: 'video/mp4' } : null;
  };
  retryContext.triggerVideoDownload = async () => true;
  retryContext.retainCapturedVideo = async (_message, captured) => captured;
  const videoRoot = vm.runInContext('new Element()', context);
  const captured = await prototype.captureVideoForMessage.call(retryContext, {
    messageId: 'm2', element: videoRoot
  }, [{ kind: 'video', src: 'blob:stale', index: 0 }], 0, videoRoot);
  assert.strictEqual(captured.blob.size, videoBlob.size);
  assert(requestTimeouts.includes(8000), 'unfetchable video URL should continue to download capture');

  const collector = Object.create(prototype);
  const jpeg = size => new Blob([new Uint8Array(size)], { type: 'image/jpeg' });
  const mediaItems = [
    { kind: 'image', role: 'attachment', index: 0, src: 'blob:thumb-a', attachmentKey: 'dom:tile-a', renditionGroupId: 'image:index:0', blob: jpeg(2_000) },
    { kind: 'image', role: 'attachment', index: 1, src: 'blob:thumb-b', attachmentKey: 'dom:tile-b', renditionGroupId: 'image:index:1', blob: jpeg(1_500) },
    { kind: 'video', role: 'attachment', index: 0, src: 'blob:stale', filename: 'clip.mov' },
    { kind: 'audio', role: 'attachment', index: 0, src: 'blob:voice', filename: 'note.ogg', attachmentKey: 'dom:voice', blob: new Blob([new Uint8Array(500)], { type: 'audio/ogg' }) },
    { kind: 'file', role: 'attachment', index: 0, src: 'blob:pdf', filename: 'report.pdf', attachmentKey: 'dom:pdf', mimeType: 'application/pdf', blob: new Blob(['%PDF-1.4\n' + ' '.repeat(800) + '\n%%EOF'], { type: 'application/pdf' }) }
  ];
  const galleryItems = [
    { kind: 'image', role: 'attachment', index: 0, src: 'blob:full-a', attachmentKey: 'gallery:photo-a', renditionGroupId: 'image:index:0', blob: jpeg(30_000) },
    { kind: 'image', role: 'attachment', index: 1, src: 'blob:full-b', attachmentKey: 'gallery:photo-b', renditionGroupId: 'image:index:1', blob: jpeg(5_000) }
  ];
  let fallbackCalls = 0;
  collector.getExportMediaItems = async () => mediaItems;
  collector.captureExpandedAlbumMedia = async () => galleryItems;
  collector.captureVideoForMessage = async () => {
    fallbackCalls++;
    return { blob: videoBlob, src: 'blob:captured-video', mimeType: 'video/mp4' };
  };
  collector.fetchMediaBlob = async media => media.blob;
  collector.persistMediaAsset = async () => null;
  collector.showExportProgress = () => {};
  collector.createMessageId = message => message.messageId;
  const message = { messageId: 'm3', mediaHint: 'video', element: vm.runInContext('new Element()', context) };
  const collected = await prototype.collectMediaAssets.call(collector, [message], {
    includeVideos: true, includeOther: true
  });
  assert.strictEqual(fallbackCalls, 1, 'video capture should run even when a stale video item exists');
  assert.strictEqual(collected.assets.map(asset => asset.kind).sort().join(','), 'audio,file,image,image,video');
  assert(collected.assets.some(asset => asset.filename.endsWith('-report.pdf')));
  assert.strictEqual(collected.unavailableVideos, 0);
  const collectedImages = collected.assets.filter(asset => asset.kind === 'image');
  assert.strictEqual(collectedImages.length, 2, 'gallery originals should replace thumbnails only at matching positions');
  assert(collectedImages.some(asset => asset.blob.size === 30_000));
  assert(collectedImages.some(asset => asset.blob.size === 5_000));
  assert(!message.media, 'temporary album Blobs must not be written onto the cached message');
  assert(message.exportMedia.every(media => !media.blob), 'message metadata must not retain attachment Blobs');

  const renderer = Object.create(prototype);
  renderer.getMessageCoverage = () => null;
  renderer.createMessageId = message => message.messageId;
  const renderMessage = {
    messageId: 'render-1', type: 'incoming', sender: 'Alex', timestamp: '14:00', text: 'files',
    mediaHint: 'video',
    exportMedia: [
      { kind: 'audio', role: 'attachment', src: 'blob:voice', filename: 'note.ogg', index: 0 },
      { kind: 'file', role: 'attachment', src: 'blob:pdf', filename: 'report.pdf', index: 0 },
      { kind: 'video', role: 'attachment', src: 'blob:video', filename: 'clip.mp4', index: 0 }
    ]
  };
  const htmlAssets = [
    { kind: 'audio', role: 'attachment', source: 'blob:voice', filename: '0001-note.ogg', index: 0, blob: new Blob([new Uint8Array(200)]) },
    { kind: 'file', role: 'attachment', source: 'blob:pdf', filename: '0002-report.pdf', index: 0, blob: new Blob([new Uint8Array(200)]) },
    { kind: 'video', role: 'attachment', source: 'blob:video', filename: '0003-video.mp4', index: 0, blob: videoBlob }
  ];
  const messageAssets = new Map([['render-1', htmlAssets]]);
  const html = prototype.createConversationHtml.call(renderer, [renderMessage], messageAssets);
  assert(html.includes('<audio controls'));
  assert(html.includes('href="media/0002-report.pdf"'));
  const messageWithoutVideoHint = { ...renderMessage, mediaHint: '' };
  const videoPlaceholder = prototype.createConversationHtml.call(renderer, [messageWithoutVideoHint], new Map(), null);
  assert(videoPlaceholder.includes('exportVideoUnavailable'), 'video descriptors should produce a warning without mediaHint');
  assert(!html.includes('print-report'), 'archive exports received PDF files instead of a chat-to-PDF report');
  const incompleteHtml = prototype.createConversationHtml.call(renderer, [renderMessage], messageAssets, null, {
    albumStatusByMessage: new Map([['render-1', { expected: 11, saved: 3, complete: false }]])
  });
  assert(incompleteHtml.includes('exportAlbumIncomplete'), 'missing hidden items must be reported even with some exported media');

  const wordStart = source.indexOf('  async exportWordDocument(');
  const wordEnd = source.indexOf('    const totalImages =', wordStart);
  assert(wordStart >= 0 && wordEnd > wordStart);
  const wordScanBlock = source.slice(wordStart, wordEnd);
  assert(!wordScanBlock.includes('Promise.all(messages.map(async message => ({'), 'Word album scans must be serial');
  console.log('media export tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
