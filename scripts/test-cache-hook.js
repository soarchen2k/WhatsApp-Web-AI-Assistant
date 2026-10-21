const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

(async () => {
  const listeners = new Map();
  const emitted = [];
  const location = { origin: 'https://web.whatsapp.com' };
  const attributes = new Map();
  const document = {
    documentElement: {
      setAttribute(name, value) { attributes.set(name, value); }
    },
    addEventListener() {}
  };
  const window = {
    addEventListener(type, listener) {
      const list = listeners.get(type) || [];
      list.push(listener);
      listeners.set(type, list);
    },
    postMessage(data) {
      emitted.push(data);
      for (const listener of listeners.get('message') || []) {
        listener({ source: window, origin: location.origin, data });
      }
    }
  };

  class FakeResponse {
    constructor(blob) {
      this.blobValue = blob;
      this.headers = { get: () => null };
    }
    clone() { return new FakeResponse(this.blobValue); }
    async blob() { return this.blobValue; }
  }
  class FakeCache {
    constructor(response) { this.response = response; }
    async match() { return this.response || undefined; }
    async matchAll() { return this.response ? [this.response] : []; }
    async put() { return undefined; }
  }

  const context = vm.createContext({
    Blob,
    Cache: FakeCache,
    Date,
    URL: {
      createObjectURL() { return 'blob:fixture'; },
      revokeObjectURL() {}
    },
    console,
    document,
    location,
    setTimeout,
    clearTimeout,
    window
  });
  vm.runInContext(fs.readFileSync(require.resolve('../media-hook.js'), 'utf8'), context);
  assert(emitted.some(message => message.type === 'hook-ready'));

  const send = (type, payload = {}) => window.postMessage({ source: 'whatsapp-ai-content', type, ...payload });
  const messages = type => emitted.filter(message => message.type === type);
  const flush = () => new Promise(resolve => setImmediate(resolve));

  let passed = 0;
  async function test(name, run) {
    try { await run(); passed++; console.log('PASS ' + name); }
    catch (error) { console.error('FAIL ' + name + '\n' + error.stack); process.exitCode = 1; }
  }

  const pdfBytes = Buffer.from('%PDF-1.7\ncache response\n%%EOF');
  const pdf = new Blob([pdfBytes], { type: 'application/pdf' });

  await test('a PDF served by the Cache API resolves the pending attachment request', async () => {
    send('begin-attachment-capture', {
      contextKey: 'cache:pdf', kind: 'file', filename: 'document.pdf', mimeType: 'application/pdf'
    });
    send('request-attachment-blob', {
      requestId: 'cache:pdf', contextKey: 'cache:pdf', kind: 'file'
    });
    const response = await new FakeCache(new FakeResponse(pdf)).match('https://media-cache/document');
    assert(response);
    await flush();
    const reply = emitted.find(message => message.type === 'attachment-blob' && message.requestId === 'cache:pdf');
    assert(reply, 'cache response did not resolve the attachment request');
    assert.strictEqual(reply.contextKey, 'cache:pdf');
    assert.strictEqual(reply.filename, 'document.pdf');
    assert.strictEqual(reply.mimeType, 'application/pdf');
    assert.deepStrictEqual(Buffer.from(await reply.blob.arrayBuffer()), pdfBytes);
  });

  await test('non-PDF bytes in a PDF context are rejected', async () => {
    send('end-attachment-capture', { contextKey: 'cache:pdf' });
    send('begin-attachment-capture', {
      contextKey: 'cache:bad-pdf', kind: 'file', filename: 'bad.pdf', mimeType: 'application/pdf'
    });
    send('request-attachment-blob', {
      requestId: 'cache:bad-pdf', contextKey: 'cache:bad-pdf', kind: 'file'
    });
    await new FakeCache(new FakeResponse(new Blob(['not a pdf'], { type: 'application/pdf' })))
      .match('https://media-cache/bad');
    await flush();
    assert(!emitted.some(message => message.type === 'attachment-blob' && message.requestId === 'cache:bad-pdf'));
  });

  await test('a cache-served video resolves the pending video request', async () => {
    send('end-attachment-capture', { contextKey: 'cache:bad-pdf' });
    send('begin-video-capture', { contextKey: 'cache:video' });
    send('request-video-blob', {
      requestId: 'cache:video', contextKey: 'cache:video'
    });
    const video = new Blob([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])], { type: '' });
    await new FakeCache(new FakeResponse(video)).match('https://media-cache/video');
    await flush();
    const reply = emitted.find(message => message.type === 'video-blob' && message.requestId === 'cache:video');
    assert(reply, 'cache video did not resolve the pending video request');
    assert.strictEqual(reply.blob.size, video.size);
  });

  await test('a PDF written to the cache during capture also resolves the request', async () => {
    send('end-video-capture', { contextKey: 'cache:video' });
    send('begin-attachment-capture', {
      contextKey: 'cache:put', kind: 'file', filename: 'written.pdf', mimeType: 'application/pdf'
    });
    send('request-attachment-blob', {
      requestId: 'cache:put', contextKey: 'cache:put', kind: 'file'
    });
    await new FakeCache().put('https://media-cache/put', new FakeResponse(pdf));
    await flush();
    const reply = emitted.find(message => message.type === 'attachment-blob' && message.requestId === 'cache:put');
    assert(reply, 'cache.put did not resolve the pending attachment request');
    assert.strictEqual(reply.filename, 'written.pdf');
    assert.deepStrictEqual(Buffer.from(await reply.blob.arrayBuffer()), pdfBytes);
    send('end-attachment-capture', { contextKey: 'cache:put' });
  });

  await test('cache reads outside an active capture are ignored', async () => {
    send('request-attachment-blob', {
      requestId: 'cache:outside', contextKey: 'cache:outside', kind: 'file'
    });
    await new FakeCache(new FakeResponse(pdf)).match('https://media-cache/outside');
    await flush();
    assert(!emitted.some(message => message.type === 'attachment-blob' && message.requestId === 'cache:outside'));
  });

  console.log(passed + ' cache hook tests passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
