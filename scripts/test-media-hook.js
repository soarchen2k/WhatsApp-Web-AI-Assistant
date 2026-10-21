const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const listeners = new Map();
const emitted = [];
const documentAttributes = new Map();
const location = { origin: 'https://web.whatsapp.com' };
const document = {
  documentElement: {
    setAttribute(name, value) {
      documentAttributes.set(name, value);
    }
  },
  addEventListener() {}
};

class HTMLAnchorElement {
  constructor(href, { download = false } = {}) {
    this.href = href;
    this.downloadPresent = download !== false;
    this.download = typeof download === 'string' ? download : download ? 'video.mp4' : '';
    this.clicked = 0;
  }

  getAttribute(name) {
    return name === 'href' ? this.href : null;
  }

  hasAttribute(name) {
    return name === 'download' && this.downloadPresent;
  }

  click() {
    this.clicked++;
  }
}
const opened = [];
const popup = { closed: false };
const window = {
  open(...args) {
    opened.push({ receiver: this, args });
    return popup;
  },
  addEventListener(type, listener) {
    const handlers = listeners.get(type) || [];
    handlers.push(listener);
    listeners.set(type, handlers);
  },
  postMessage(data) {
    emitted.push(data);
    for (const listener of listeners.get('message') || []) {
      listener({ source: window, origin: location.origin, data });
    }
  }
};

let objectUrlSequence = 0;
const objectUrlBlobs = new Map();
const fetchOverrides = new Map();
const HookURL = {
  createObjectURL(blob) {
    const url = `blob:https://web.whatsapp.com/test-${++objectUrlSequence}`;
    objectUrlBlobs.set(url, blob);
    return url;
  },
  revokeObjectURL() {}
};

let fetchCalls = 0;
let clock = Date.now();
class HookDate extends Date {
  static now() { return clock; }
}

const context = vm.createContext({
  Blob,
  Date: HookDate,
  fetch: async href => {
    fetchCalls++;
    if (fetchOverrides.has(href)) return fetchOverrides.get(href)();
    return {
      ok: true,
      headers: { get: () => null },
      blob: async () => objectUrlBlobs.get(href) || new Blob([Buffer.alloc(256, 3)], {
        type: href.startsWith('blob:') ? 'video/mp4' : 'text/html'
      })
    };
  },
  HTMLAnchorElement,
  URL: HookURL,
  console,
  document,
  location,
  setTimeout,
  clearTimeout,
  window
});

vm.runInContext(fs.readFileSync(require.resolve('../media-hook.js'), 'utf8'), context);
assert(emitted.some(message => message.type === 'hook-ready'), 'hook did not announce readiness');
assert.strictEqual(documentAttributes.get('data-whatsapp-ai-media-hook'), 'ready');

window.postMessage({
  source: 'whatsapp-ai-content',
  type: 'begin-video-capture',
  contextKey: 'message:test'
});

const video = new Blob([Buffer.alloc(512, 7)], { type: 'video/mp4' });
const url = HookURL.createObjectURL(video);
const available = emitted.find(message => message.type === 'video-available' && message.contextKey === 'message:test');
assert(available, 'captured video was not announced');
assert(available.blob instanceof Blob, 'video announcement did not include the retained Blob');
assert.strictEqual(available.blob.size, 512);
window.postMessage({
  source: 'whatsapp-ai-content',
  type: 'request-video-blob',
  requestId: 'request:test',
  contextKey: 'message:test',
  urls: [url],
  timeoutMs: 1000
});

const response = emitted.find(message => message.type === 'video-blob' && message.requestId === 'request:test');
assert(response, 'captured video was not returned');
assert.strictEqual(response.contextKey, 'message:test');
assert.strictEqual(response.mimeType, 'video/mp4');
assert.strictEqual(response.size, 512);
assert(response.blob instanceof Blob);
assert.strictEqual(documentAttributes.get('data-whatsapp-ai-video-blobs'), '1');

window.postMessage({
  source: 'whatsapp-ai-content',
  type: 'end-video-capture',
  contextKey: 'message:test'
});
window.postMessage({
  source: 'whatsapp-ai-content',
  type: 'begin-video-capture',
  contextKey: 'message:anchor'
});

const unrelatedLink = new HTMLAnchorElement('https://example.com/archive.zip', { download: true });
unrelatedLink.click();
assert.strictEqual(unrelatedLink.clicked, 1, 'HTTPS downloads must bypass the media hook');
assert.strictEqual(fetchCalls, 0, 'HTTPS downloads must never be fetched by the media hook');

const navigationLink = new HTMLAnchorElement('blob:https://web.whatsapp.com/navigation');
navigationLink.click();
assert.strictEqual(navigationLink.clicked, 1, 'anchors without download must bypass the media hook');

const downloadUrl = HookURL.createObjectURL(new Blob([Buffer.alloc(256, 9)], { type: 'video/mp4' }));
const videoDownload = new HTMLAnchorElement(downloadUrl, { download: true });
videoDownload.click();
assert.strictEqual(videoDownload.clicked, 0, 'captured video downloads must not start a duplicate browser download');
assert(emitted.some(message => message.type === 'video-available' && message.contextKey === 'message:anchor'),
  'anchor video was not associated with the active capture');

const send = (type, payload = {}) => window.postMessage({ source: 'whatsapp-ai-content', type, ...payload });
const hookMessages = () => emitted.filter(message => message.source === 'whatsapp-ai-media-hook');
const responseFor = requestId => hookMessages().find(message => message.requestId === requestId);
const beginAttachment = (contextKey, kind = 'file', filename = 'report.pdf', mimeType = 'application/pdf') => {
  send('end-video-capture');
  send('end-attachment-capture');
  send('begin-attachment-capture', { contextKey, kind, filename, mimeType });
  assert(hookMessages().some(message => message.type === 'capture-ready' && message.contextKey === contextKey &&
    message.kind === kind && message.channel === 'attachment'), 'attachment capture was not acknowledged');
};
const flush = () => new Promise(resolve => setImmediate(resolve));
const attachmentFor = url => hookMessages().find(message => message.type === 'attachment-available' && message.url === url);

async function testPdfPreviews(pdf, pdfBytes) {
  const request = key => send('request-attachment-blob', {
    requestId: key, contextKey: key, kind: 'file', urls: ['blob:stale-preview-url']
  });
  const bind = (contextKey, url, extra = {}) => send('bind-attachment-preview', {
    contextKey, kind: 'file', url, ...extra
  });
  const localResponse = blob => ({ ok: true, headers: { get: () => null }, blob: async () => blob });

  beginAttachment('preview:bound');
  request('preview:bound');
  const competing = HookURL.createObjectURL(new Blob(['%PDF-1.7 wrong prefetched file'], { type: 'application/pdf' }));
  const exact = HookURL.createObjectURL(pdf);
  send('request-attachment-blob', { requestId: 'preview:unowned-exact', contextKey: 'preview:bound', kind: 'file', url: competing });
  await flush();
  assert(!responseFor('preview:bound'), 'prefetched PDF automatically resolved a contextual request');
  assert(!responseFor('preview:unowned-exact'), 'prefetched PDF resolved an exact URL request');
  const beforeBoundFetch = fetchCalls;
  bind('preview:bound', exact, { filename: 'report.pdf' });
  await flush();
  assert.strictEqual(responseFor('preview:bound').url, exact, 'binding selected a competing prefetched PDF');
  assert.strictEqual(responseFor('preview:bound').blob, pdf, 'preview binding replaced original bytes');
  assert.deepStrictEqual(Buffer.from(await responseFor('preview:bound').blob.arrayBuffer()), pdfBytes);
  assert.strictEqual(fetchCalls, beforeBoundFetch, 'retained preview was refetched');
  HookURL.createObjectURL(new Blob(['%PDF-1.7 later prefetch'], { type: 'application/pdf' }));
  send('request-attachment-blob', { requestId: 'preview:later', contextKey: 'preview:bound', kind: 'file' });
  assert.strictEqual(responseFor('preview:later').url, exact, 'later prefetch displaced verified preview');

  beginAttachment('preview:popup');
  request('preview:popup');
  const popupUrl = HookURL.createObjectURL(pdf);
  const popupReceiver = { custom: true };
  assert.strictEqual(window.open.call(popupReceiver, popupUrl, '_blank', 'noopener'), popup);
  assert.strictEqual(opened.at(-1).receiver, popupReceiver, 'window.open receiver changed');
  assert.deepStrictEqual(opened.at(-1).args, [popupUrl, '_blank', 'noopener']);
  await flush();
  assert.strictEqual(responseFor('preview:popup').blob, pdf, 'popup PDF preview was not captured');

  beginAttachment('preview:anchor');
  request('preview:anchor');
  const previewAnchor = new HTMLAnchorElement(HookURL.createObjectURL(pdf));
  previewAnchor.click();
  assert.strictEqual(previewAnchor.clicked, 1, 'preview navigation must still open normally');
  await flush();
  assert.strictEqual(responseFor('preview:anchor').blob, pdf);

  for (const mode of ['blob', 'data']) {
    const key = 'preview:fetch:' + mode;
    beginAttachment(key);
    request(key);
    const url = mode === 'blob' ? 'blob:https://web.whatsapp.com/existing-preview' : 'data:application/pdf;base64,JVBERi0xLjc=';
    fetchOverrides.set(url, async () => localResponse(pdf));
    bind(key, url);
    await flush();
    assert.strictEqual(responseFor(key).blob, pdf, 'unretained local preview was not fetched');
  }

  beginAttachment('preview:invalid');
  request('preview:invalid');
  for (const blob of [new Blob(['not a PDF'], { type: 'application/pdf' }),
    new Blob(['%PDF-1.7 wrong MIME'], { type: 'text/html' }), new Blob([], { type: 'application/pdf' })]) {
    const invalidUrl = HookURL.createObjectURL(blob);
    bind('preview:invalid', invalidUrl);
    window.open(invalidUrl);
    await flush();
    assert(!responseFor('preview:invalid'), 'invalid PDF bytes or MIME granted preview ownership');
  }
  const remoteFetches = fetchCalls;
  for (const url of ['https://example.com/report.pdf', 'data:text/html,%PDF-1.7', 'data:application/pdfx,hello']) {
    bind('preview:invalid', url);
    assert.strictEqual(window.open(url, '_blank'), popup);
    const anchor = new HTMLAnchorElement(url);
    anchor.click();
    assert.strictEqual(anchor.clicked, 1);
  }
  assert.strictEqual(fetchCalls, remoteFetches, 'remote/non-PDF navigation was fetched');
  const invalidContextUrl = HookURL.createObjectURL(pdf);
  bind('other:context', invalidContextUrl);
  bind('preview:invalid', invalidContextUrl, { kind: 'audio' });
  bind('preview:invalid', invalidContextUrl, { filename: 'different.pdf' });
  await flush();
  assert(!responseFor('preview:invalid'), 'invalid preview binding scope was accepted');

  beginAttachment('preview:old');
  const oldUrl = HookURL.createObjectURL(pdf);
  beginAttachment('preview:new');
  request('preview:new');
  const beforeStaleFetch = fetchCalls;
  bind('preview:old', oldUrl);
  bind('preview:new', oldUrl);
  window.open(oldUrl);
  await flush();
  assert(!responseFor('preview:new'), 'retained old-context PDF was rebound');
  assert.strictEqual(fetchCalls, beforeStaleFetch, 'stale retained preview must not be refetched');

  beginAttachment('preview:docx', 'file', 'report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  request('preview:docx');
  const beforeDocxFetch = fetchCalls;
  bind('preview:docx', 'blob:https://web.whatsapp.com/not-pdf-context');
  window.open('blob:https://web.whatsapp.com/not-pdf-context');
  await flush();
  assert.strictEqual(fetchCalls, beforeDocxFetch, 'non-PDF context intercepted preview navigation');
  const docx = new Blob(['PK original docx bytes'], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
  new HTMLAnchorElement(HookURL.createObjectURL(docx), { download: 'report.docx' }).click();
  assert.strictEqual(responseFor('preview:docx').blob, docx, 'DOCX direct download regressed');

  for (const ending of ['end', 'replace', 'expire', 'cancel']) {
    const key = 'preview:late:' + ending;
    beginAttachment(key);
    request(key);
    let finish;
    const lateUrl = 'blob:https://web.whatsapp.com/' + key;
    fetchOverrides.set(lateUrl, () => new Promise(resolve => { finish = resolve; }));
    bind(key, lateUrl);
    if (ending === 'end') send('end-attachment-capture', { contextKey: key });
    if (ending === 'replace') beginAttachment(key); // same key, different capture instance
    if (ending === 'expire') clock += 36 * 1000;
    if (ending === 'cancel') send('cancel-attachment-request', { requestId: key });
    finish(localResponse(pdf));
    await flush();
    assert(!responseFor(key), ending + ' preview request was answered late');
    if (ending !== 'cancel') assert(!attachmentFor(lateUrl), ending + ' capture retained late preview');
  }

  send('end-attachment-capture');
  const inactiveFetches = fetchCalls;
  assert.strictEqual(window.open(), popup);
  assert.deepStrictEqual(opened.at(-1).args, [], 'argument-free window.open changed');
  window.open('blob:https://web.whatsapp.com/unscoped-popup');
  await flush();
  assert.strictEqual(fetchCalls, inactiveFetches, 'inactive context fetched a popup');

  beginAttachment('preview:header-old');
  request('preview:header-old');
  let finishHeader;
  class DelayedHeaderBlob extends Blob {
    slice() { return { text: () => new Promise(resolve => { finishHeader = resolve; }) }; }
  }
  const delayedUrl = HookURL.createObjectURL(new DelayedHeaderBlob([pdfBytes], { type: 'application/pdf' }));
  bind('preview:header-old', delayedUrl);
  beginAttachment('preview:header-new');
  finishHeader('%PDF-');
  await flush();
  assert(!responseFor('preview:header-old'), 'delayed header verification survived capture replacement');

  beginAttachment('preview:stream');
  request('preview:stream');
  const validStreamUrl = 'blob:https://web.whatsapp.com/valid-preview-stream';
  let streamReads = 0;
  fetchOverrides.set(validStreamUrl, async () => ({ ok: true,
    headers: { get: name => name === 'content-type' ? 'application/pdf' : null },
    body: { getReader: () => ({ read: async () => streamReads++
      ? { done: true } : { done: false, value: pdfBytes }, releaseLock() {} }) }
  }));
  bind('preview:stream', validStreamUrl);
  await flush();
  assert.deepStrictEqual(Buffer.from(await responseFor('preview:stream').blob.arrayBuffer()), pdfBytes,
    'bounded stream reader changed PDF bytes');

  beginAttachment('preview:limit');
  request('preview:limit');
  let oversizedBodyRead = false;
  const oversizedUrl = 'blob:https://web.whatsapp.com/oversized-preview';
  fetchOverrides.set(oversizedUrl, async () => ({ ok: true,
    headers: { get: name => name === 'content-length' ? String(128 * 1024 * 1024 + 1) : null },
    blob: async () => { oversizedBodyRead = true; return pdf; }
  }));
  bind('preview:limit', oversizedUrl);
  await flush();
  assert(!oversizedBodyRead, 'oversized response body was read');
  let streamCancelled = false;
  const streamUrl = 'blob:https://web.whatsapp.com/oversized-stream';
  fetchOverrides.set(streamUrl, async () => ({ ok: true, headers: { get: () => null },
    body: { getReader: () => ({
      read: async () => ({ done: false, value: { byteLength: 128 * 1024 * 1024 + 1 } }),
      cancel: async () => { streamCancelled = true; }, releaseLock() {}
    }) }
  }));
  bind('preview:limit', streamUrl);
  await flush();
  assert(streamCancelled, 'chunked preview over the byte limit was not cancelled');
  assert(!responseFor('preview:limit'), 'oversized preview was captured');
}

async function testAttachments() {
  send('end-video-capture');
  const pdfBytes = Buffer.from([37, 80, 68, 70, 45, 49, 46, 55, 10, 0, 255, 128, 42]);
  const pdf = new Blob([pdfBytes], { type: 'application/pdf' });
  await testPdfPreviews(pdf, pdfBytes);
  send('end-attachment-capture');
  const outsideUrl = HookURL.createObjectURL(pdf);
  assert(!hookMessages().some(message => message.url === outsideUrl), 'PDF outside capture scope must not be retained');
  const outsideDownload = new HTMLAnchorElement(outsideUrl, { download: 'report.pdf' });
  const beforeOutsideFetch = fetchCalls;
  outsideDownload.click();
  assert.strictEqual(outsideDownload.clicked, 1, 'unscoped PDF download should pass through');
  assert.strictEqual(fetchCalls, beforeOutsideFetch);

  beginAttachment('pdf:exact');
  send('request-attachment-blob', { requestId: 'pdf:pending', kind: 'file', contextKey: 'pdf:exact' });
  send('request-video-blob', { requestId: 'pdf:not-video', contextKey: 'pdf:exact' });
  send('request-attachment-blob', { requestId: 'pdf:not-audio', kind: 'audio', contextKey: 'pdf:exact' });
  const competingPdf = new Blob(['wrong prefetched PDF'], { type: 'application/pdf' });
  const competingPdfUrl = HookURL.createObjectURL(competingPdf);
  assert(!responseFor('pdf:pending'), 'prefetched PDF resolved attachment request before anchor');
  const wrongPdfAnchor = new HTMLAnchorElement(competingPdfUrl, { download: 'unrelated.pdf' });
  wrongPdfAnchor.click();
  assert.strictEqual(wrongPdfAnchor.clicked, 1, 'mismatched filename anchor must bypass capture');
  assert(!responseFor('pdf:pending'), 'mismatched filename anchor resolved attachment request');
  const pdfUrl = HookURL.createObjectURL(pdf);
  assert(!responseFor('pdf:pending'), 'unverified PDF resolved attachment request');
  send('request-attachment-blob', { requestId: 'pdf:unowned-url', kind: 'file', contextKey: 'pdf:exact', url: pdfUrl });
  assert(!responseFor('pdf:unowned-url'), 'exact attachment URL bypassed owned-download requirement');
  const exactPdfAnchor = new HTMLAnchorElement(pdfUrl, { download: 'report.pdf' });
  exactPdfAnchor.click();
  assert.strictEqual(exactPdfAnchor.clicked, 0);
  assert.strictEqual(responseFor('pdf:unowned-url').blob, pdf);
  const announcement = attachmentFor(pdfUrl);
  assert(announcement, 'PDF was not announced on attachment channel');
  assert.strictEqual(announcement.kind, 'file');
  assert.strictEqual(announcement.filename, 'report.pdf');
  assert.strictEqual(announcement.mimeType, 'application/pdf');
  assert.strictEqual(announcement.blob, pdf, 'capture must retain the exact original Blob');
  assert.deepStrictEqual(Buffer.from(await announcement.blob.arrayBuffer()), pdfBytes);
  const pending = responseFor('pdf:pending');
  assert(pending && pending.type === 'attachment-blob');
  assert.deepStrictEqual(Buffer.from(await pending.blob.arrayBuffer()), pdfBytes);
  assert(!responseFor('pdf:not-video'), 'PDF resolved a pending video request');
  assert(!responseFor('pdf:not-audio'), 'PDF resolved a pending audio request');
  assert(!hookMessages().some(message => message.url === pdfUrl && message.type.startsWith('video-')));

  for (const [requestId, type, extra] of [
    ['wrong:video', 'request-video-blob', {}],
    ['wrong:kind', 'request-attachment-blob', { kind: 'audio' }],
    ['wrong:context', 'request-attachment-blob', { kind: 'file', contextKey: 'other:context' }],
    ['wrong:no-kind', 'request-attachment-blob', {}]
  ]) {
    send(type, { requestId, url: pdfUrl, ...extra });
    assert(!responseFor(requestId), requestId + ' unexpectedly returned a PDF');
  }
  send('request-attachment-blob', { requestId: 'pdf:by-url', kind: 'file', contextKey: 'pdf:exact', url: pdfUrl });
  assert.strictEqual(responseFor('pdf:by-url').blob, pdf);
  send('request-attachment-blob', { requestId: 'pdf:wrong-url', kind: 'file', contextKey: 'pdf:exact', urls: ['blob:missing'] });
  assert.strictEqual(responseFor('pdf:wrong-url').blob, pdf, 'owned attachment must supersede stale known URLs');

  const fetchBeforeBypass = fetchCalls;
  for (const href of ['https://example.com/report.pdf', 'data:image/png;base64,AAAA', 'data:text/html,hello', 'data:video/mp4;base64,AAAA']) {
    const anchor = new HTMLAnchorElement(href, { download: 'report.pdf' });
    anchor.click();
    assert.strictEqual(anchor.clicked, 1, href + ' must bypass attachment interception');
  }
  const noDownload = new HTMLAnchorElement(outsideUrl);
  noDownload.click();
  assert.strictEqual(noDownload.clicked, 1);
  assert.strictEqual(fetchCalls, fetchBeforeBypass, 'unrelated URLs must never be fetched');

  beginAttachment('pdf:existing', 'file', '', 'application/pdf');
  send('request-attachment-blob', { requestId: 'pdf:existing', kind: 'file', contextKey: 'pdf:existing' });
  const existingDownload = new HTMLAnchorElement(outsideUrl, { download: 'original-name.pdf' });
  existingDownload.click();
  await flush();
  const existing = responseFor('pdf:existing');
  assert(existing, 'existing PDF blob URL download was not captured');
  assert.strictEqual(existingDownload.clicked, 0);
  assert.strictEqual(existing.filename, 'original-name.pdf');
  assert.deepStrictEqual(Buffer.from(await existing.blob.arrayBuffer()), pdfBytes);

  beginAttachment('pdf:retained', 'file', 'folder/anchor-name.pdf');
  const retainedUrl = HookURL.createObjectURL(pdf);
  const retainedAnchor = new HTMLAnchorElement(retainedUrl, { download: 'anchor-name.pdf' });
  const beforeRetainedFetch = fetchCalls;
  retainedAnchor.click();
  send('request-attachment-blob', { requestId: 'pdf:renamed', kind: 'file', url: retainedUrl });
  assert.strictEqual(responseFor('pdf:renamed').filename, 'anchor-name.pdf');
  assert.strictEqual(retainedAnchor.clicked, 0);
  assert.strictEqual(fetchCalls, beforeRetainedFetch, 'retained downloads must not refetch');
  for (const downloadName of ['', 'true']) {
    beginAttachment('pdf:generic:' + downloadName);
    const genericUrl = HookURL.createObjectURL(pdf);
    send('request-attachment-blob', { requestId: 'pdf:generic:' + downloadName, kind: 'file', contextKey: 'pdf:generic:' + downloadName });
    const genericAnchor = new HTMLAnchorElement(genericUrl, { download: downloadName });
    genericAnchor.click();
    assert.strictEqual(genericAnchor.clicked, 0, 'generic download attribute was rejected');
    assert.strictEqual(responseFor('pdf:generic:' + downloadName).filename, 'report.pdf', 'generic download attribute lost context filename');
  }

  beginAttachment('file:types', 'file', 'document.bin', '');
  for (const mimeType of ['text/html', 'application/xhtml+xml', 'image/png', 'video/mp4', 'audio/ogg', 'application/mp4']) {
    const rejectedUrl = HookURL.createObjectURL(new Blob(['wrong asset'], { type: mimeType }));
    assert(!attachmentFor(rejectedUrl), mimeType + ' contaminated file capture');
  }
  for (const mimeType of ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream', '', 'text/plain', 'text/csv']) {
    const acceptedUrl = HookURL.createObjectURL(new Blob(['document'], { type: mimeType }));
    assert(attachmentFor(acceptedUrl), mimeType + ' file was not accepted');
  }
  beginAttachment('file:no-name', 'file', '', '');
  for (const mimeType of ['text/plain', 'text/csv']) {
    const rejectedUrl = HookURL.createObjectURL(new Blob(['unnamed text'], { type: mimeType }));
    assert(!attachmentFor(rejectedUrl), 'unnamed ' + mimeType + ' must not be captured');
  }
  beginAttachment('pdf:mime', 'file', 'report.pdf', 'application/pdf');
  const otherDocument = HookURL.createObjectURL(new Blob(['wrong document'], { type: 'application/msword' }));
  assert(!attachmentFor(otherDocument), 'mismatched document MIME type was captured');
  const badDownloadUrl = HookURL.createObjectURL(new Blob(['<html>wrong response</html>'], { type: 'text/html' }));
  const badDownload = new HTMLAnchorElement(badDownloadUrl, { download: 'report.pdf' });
  badDownload.click();
  await flush();
  assert.strictEqual(badDownload.clicked, 1, 'rejected downloaded MIME must restore browser download');
  assert(!attachmentFor(badDownloadUrl), 'download anchor bypassed the attachment MIME check');

  beginAttachment('audio:exact', 'audio', 'voice.ogg', 'audio/ogg; codecs=opus');
  const audio = new Blob([Buffer.from([79, 103, 103, 83, 0, 255])], { type: 'audio/ogg; codecs=opus' });
  const audioUrl = HookURL.createObjectURL(audio);
  assert.strictEqual(attachmentFor(audioUrl).kind, 'audio');
  const audioAnchor = new HTMLAnchorElement(audioUrl, { download: 'voice.ogg' });
  audioAnchor.click();
  send('request-attachment-blob', { requestId: 'audio:exact', kind: 'audio', url: audioUrl });
  assert.strictEqual(responseFor('audio:exact').filename, 'voice.ogg');
  assert.strictEqual(responseFor('audio:exact').blob, audio);
  send('request-attachment-blob', { requestId: 'audio:not-file', kind: 'file', url: audioUrl });
  assert(!responseFor('audio:not-file'));
  const audioPdfUrl = HookURL.createObjectURL(pdf);
  assert(!attachmentFor(audioPdfUrl), 'audio context captured PDF');
  send('end-video-capture');
  const audioAfterWrongEnd = HookURL.createObjectURL(audio);
  assert(attachmentFor(audioAfterWrongEnd), 'video end must not end attachment capture');
  send('end-attachment-capture', { contextKey: 'audio:exact' });
  const audioOutsideUrl = HookURL.createObjectURL(audio);
  assert(!attachmentFor(audioOutsideUrl), 'unscoped audio must not be retained');

  for (const [key, kind, mimeType, filename, blob] of [
    ['data:pdf', 'file', 'application/pdf', 'data.pdf', pdf],
    ['data:audio', 'audio', 'audio/ogg', 'data.ogg', audio]
  ]) {
    beginAttachment(key, kind, filename, mimeType);
    const dataUrl = 'data:' + mimeType + ';base64,AAAA';
    fetchOverrides.set(dataUrl, async () => ({ ok: true, headers: { get: () => null }, blob: async () => blob }));
    const anchor = new HTMLAnchorElement(dataUrl, { download: filename });
    anchor.click();
    await flush();
    assert.strictEqual(anchor.clicked, 0);
    assert(attachmentFor(dataUrl), 'allowed data URL download was not captured');
  }

  beginAttachment('cancel:attachment');
  send('request-attachment-blob', { requestId: 'cancel:shared', kind: 'file', contextKey: 'cancel:attachment' });
  send('request-video-blob', { requestId: 'cancel:shared', contextKey: 'cancel:attachment' });
  send('cancel-video-request', { requestId: 'cancel:shared' });
  const cancellationUrl = HookURL.createObjectURL(pdf);
  new HTMLAnchorElement(cancellationUrl, { download: 'report.pdf' }).click();
  assert(responseFor('cancel:shared'), 'video cancellation must not cancel attachment request');
  beginAttachment('cancel:real');
  send('request-attachment-blob', { requestId: 'cancel:real', kind: 'file', contextKey: 'cancel:real' });
  send('cancel-attachment-request', { requestId: 'cancel:real' });
  const cancelledUrl = HookURL.createObjectURL(pdf);
  new HTMLAnchorElement(cancelledUrl, { download: 'report.pdf' }).click();
  assert(!responseFor('cancel:real'), 'cancelled attachment request was answered');

  beginAttachment('late:old', 'file', 'late.pdf');
  let finishDownload;
  const lateUrl = 'blob:https://web.whatsapp.com/late-pdf';
  fetchOverrides.set(lateUrl, () => new Promise(resolve => { finishDownload = resolve; }));
  const lateAnchor = new HTMLAnchorElement(lateUrl, { download: 'late.pdf' });
  lateAnchor.click();
  beginAttachment('late:new');
  finishDownload({ ok: true, headers: { get: () => null }, blob: async () => pdf });
  await flush();
  assert(!attachmentFor(lateUrl), 'ended capture accepted a delayed download');
  assert.strictEqual(lateAnchor.clicked, 1, 'ended capture must restore the original download');

  beginAttachment('lease:attachment');
  clock += 34 * 1000;
  assert(attachmentFor(HookURL.createObjectURL(pdf)), 'attachment capture lease ended before 35 seconds');
  clock += 2000;
  assert(!attachmentFor(HookURL.createObjectURL(pdf)), 'expired attachment capture retained a PDF');

  const globalVideo = new Blob(['globally retained video'], { type: 'video/mp4' });
  const globalVideoUrl = HookURL.createObjectURL(globalVideo);
  send('request-video-blob', { requestId: 'video:global-url', contextKey: 'video:later-context', url: globalVideoUrl });
  assert.strictEqual(responseFor('video:global-url').blob, globalVideo, 'exact global URL was rejected by later request context');
  send('request-video-blob', { requestId: 'video:global-urls', contextKey: 'video:later-context', urls: [globalVideoUrl] });
  assert.strictEqual(responseFor('video:global-urls').blob, globalVideo, 'exact global URL list was rejected by later request context');
  send('request-video-blob', { requestId: 'video:global-context-only', contextKey: 'video:later-context' });
  assert(!responseFor('video:global-context-only'), 'unscoped global video resolved a context-only request');
  send('request-attachment-blob', { requestId: 'video:global-wrong-channel', kind: 'file', contextKey: 'video:later-context', url: globalVideoUrl });
  assert(!responseFor('video:global-wrong-channel'), 'global URL bypassed channel and kind matching');

  send('begin-video-capture', { contextKey: 'video:evidence' });
  send('request-video-blob', { requestId: 'video:context-only', contextKey: 'video:evidence' });
  const firstVideoUrl = HookURL.createObjectURL(new Blob(['first video'], { type: 'video/mp4' }));
  assert(!responseFor('video:context-only'), 'unverified video prefetch resolved context-only request');
  send('request-video-blob', { requestId: 'video:precise', contextKey: 'video:evidence', url: firstVideoUrl });
  assert.strictEqual(responseFor('video:precise').url, firstVideoUrl);
  send('request-video-blob', { requestId: 'video:missing', contextKey: 'video:evidence', urls: ['blob:unknown'] });
  HookURL.createObjectURL(new Blob(['prefetched video'], { type: 'video/mp4' }));
  assert(!responseFor('video:missing'), 'video known URLs fell back to contextual prefetch');
  send('request-video-blob', { requestId: 'video:precise-after-prefetch', contextKey: 'video:evidence', urls: [firstVideoUrl] });
  assert.strictEqual(responseFor('video:precise-after-prefetch').url, firstVideoUrl, 'explicit URL lost to contextual prefetch');
  const ownedAnchor = new HTMLAnchorElement(firstVideoUrl, { download: 'owned.mp4' });
  ownedAnchor.click();
  assert.strictEqual(responseFor('video:context-only').url, firstVideoUrl, 'owned anchor did not resolve context-only video request');
  assert.strictEqual(responseFor('video:missing').url, firstVideoUrl, 'owned anchor did not supersede stale stream URLs');
  send('request-video-blob', { requestId: 'video:owned-existing', contextKey: 'video:evidence', urls: ['blob:stale-stream'] });
  assert.strictEqual(responseFor('video:owned-existing').url, firstVideoUrl, 'retained owned anchor did not supersede stale URLs');
  send('request-video-blob', { requestId: 'video:wrong-context', contextKey: 'video:other', url: firstVideoUrl });
  assert(!responseFor('video:wrong-context'), 'video URL lookup ignored context');

  send('end-video-capture');
  send('begin-video-capture', { contextKey: 'video:lease' });
  clock += 34 * 1000;
  const leasedVideoUrl = HookURL.createObjectURL(new Blob(['leased video'], { type: 'video/mp4' }));
  send('request-video-blob', { requestId: 'video:lease', contextKey: 'video:lease', url: leasedVideoUrl });
  assert(responseFor('video:lease'), 'video lease ended before 35 seconds');
  console.log('media hook video, attachment bytes, MIME, context, URL, cancellation, and download-scope tests passed');
}

testAttachments().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
