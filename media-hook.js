// Runs in WhatsApp's MAIN world before the application initializes. Content
// scripts cannot see page-owned JavaScript objects, so this bridge retains
// decrypted media Blobs long enough for the isolated exporter to request them.
(() => {
  'use strict';

  const HOOK_SOURCE = 'whatsapp-ai-media-hook';
  const CONTENT_SOURCE = 'whatsapp-ai-content';
  const MAX_RECORDS = 12;
  const MAX_PENDING_REQUESTS = 20;
  const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
  const MAX_CAPTURE_BYTES = 128 * 1024 * 1024;
  const RECORD_TTL_MS = 10 * 60 * 1000;
  const REQUEST_TTL_MS = 12 * 1000;
  const CAPTURE_TTL_MS = 35 * 1000;

  if (window.__whatsappAIMediaHookInstalled) return;
  Object.defineProperty(window, '__whatsappAIMediaHookInstalled', {
    value: true,
    configurable: false,
    enumerable: false
  });

  const records = new Map();
  const pendingRequests = new Map();
  let activeContext = null;
  let totalBytes = 0;

  const updateDiagnostics = () => {
    const root = document.documentElement;
    if (!root) return;
    root.setAttribute('data-whatsapp-ai-media-hook', 'ready');
    root.setAttribute('data-whatsapp-ai-video-blobs', String(
      Array.from(records.values()).filter(record => record.channel === 'video').length
    ));
  };
  if (document.documentElement) updateDiagnostics();
  else document.addEventListener('DOMContentLoaded', updateDiagnostics, { once: true });

  const post = payload => window.postMessage({ source: HOOK_SOURCE, ...payload }, location.origin);
  const normalizeType = type => String(type || '').split(';')[0].trim().toLowerCase();
  const isGenericType = type => !type || type === 'application/octet-stream';
  const filenameKey = name => String(name || '').replaceAll(String.fromCharCode(92), '/').split('/').pop().trim().normalize('NFC').toLowerCase();
  const isFileType = (type, filename) => isGenericType(type) || (
    type.startsWith('application/') && !['application/xhtml+xml', 'application/javascript', 'application/ecmascript', 'application/mp4'].includes(type)
  ) || (Boolean(filename) && ['text/plain', 'text/csv'].includes(type));

  const cleanup = () => {
    const now = Date.now();
    for (const [url, record] of records) {
      if (now - record.createdAt > RECORD_TTL_MS) {
        records.delete(url);
        totalBytes -= record.size;
      }
    }
    for (const [key, request] of pendingRequests) {
      if (request.expiresAt <= now) pendingRequests.delete(key);
    }
    while (records.size > MAX_RECORDS || totalBytes > MAX_TOTAL_BYTES) {
      const oldestKey = records.keys().next().value;
      if (!oldestKey) break;
      const oldest = records.get(oldestKey);
      records.delete(oldestKey);
      totalBytes -= oldest?.size || 0;
    }
    updateDiagnostics();
  };

  const compatibleRecord = (request, record) => record.channel === request.channel &&
    record.kind === request.kind && (!request.contextKey || !record.contextKey || record.contextKey === request.contextKey);
  const matchesUrl = (request, record) => request.url === record.url || request.urls?.includes(record.url);
  const matchesRecord = (request, record) => {
    if (!compatibleRecord(request, record) ||
        (record.channel === 'attachment' && !record.ownedDownload && !record.ownedPreview)) return false;
    if (matchesUrl(request, record)) return true;
    const matchesContext = Boolean(request.contextKey && request.contextKey === record.contextKey);
    // Verified downloads/previews may supersede stale stream URLs. Merely
    // retaining a prefetched Blob never grants ownership.
    if (matchesContext && (record.ownedDownload || record.ownedPreview)) return true;
    if (request.url || request.urls?.length) return false;
    return matchesContext && record.channel === 'attachment';
  };
  const findRecord = request => {
    const direct = records.get(request.url);
    if (direct && matchesRecord(request, direct)) return direct;
    const candidates = Array.from(records.values()).reverse();
    return candidates.find(record => matchesUrl(request, record) && matchesRecord(request, record)) ||
      candidates.find(record => matchesRecord(request, record)) || null;
  };

  const recordPayload = record => ({
    contextKey: record.contextKey || '',
    url: record.url,
    mimeType: record.mimeType,
    size: record.size,
    blob: record.blob,
    ...(record.channel === 'attachment' ? { kind: record.kind, filename: record.filename } : {})
  });
  const announceRecord = record => post({
    type: record.channel === 'attachment' ? 'attachment-available' : 'video-available',
    ...recordPayload(record)
  });
  const respondWithRecord = (requestId, record) => {
    if (!record?.blob) return false;
    post({
      type: record.channel === 'attachment' ? 'attachment-blob' : 'video-blob',
      requestId,
      ...recordPayload(record)
    });
    return true;
  };
  const resolvePendingRequests = record => {
    const now = Date.now();
    for (const [key, request] of pendingRequests) {
      if (request.expiresAt <= now) {
        pendingRequests.delete(key);
        continue;
      }
      if (matchesRecord(request, record)) {
        respondWithRecord(request.requestId, record);
        pendingRequests.delete(key);
      }
    }
  };

  const acceptsBlob = (blob, captureContext, filename = captureContext?.filename || '') => {
    if (!(blob instanceof Blob) || blob.size > MAX_CAPTURE_BYTES) return false;
    const type = normalizeType(blob.type);
    if (captureContext?.channel !== 'attachment') {
      return type.startsWith('video/') || (Boolean(captureContext) && (
        isGenericType(type) || type === 'application/mp4'
      ));
    }
    const expected = captureContext.mimeType;
    if (captureContext.kind === 'file') {
      if (!isFileType(type, filename) || !isFileType(expected, filename)) return false;
    } else if (!type.startsWith('audio/') && !(isGenericType(type) && expected.startsWith('audio/'))) {
      return false;
    }
    return isGenericType(type) || isGenericType(expected) || type === expected;
  };

  const rememberBlob = (blob, url, captureContext, filename = captureContext?.filename || '', ownedPreview = false) => {
    if (!acceptsBlob(blob, captureContext, filename)) return false;
    cleanup();
    const channel = captureContext?.channel || 'video';
    const record = {
      blob,
      url,
      channel,
      kind: captureContext?.kind || 'video',
      filename,
      ownedDownload: Boolean(captureContext?.downloadUrl === url),
      ownedPreview,
      captureContext,
      mimeType: blob.type || captureContext?.mimeType || (channel === 'video' ? 'video/mp4' : 'application/octet-stream'),
      size: blob.size,
      createdAt: Date.now(),
      contextKey: captureContext?.contextKey || ''
    };
    const previous = records.get(url);
    if (previous) totalBytes -= previous.size;
    records.set(url, record);
    totalBytes += record.size;
    announceRecord(record);
    resolvePendingRequests(record);
    cleanup();
    return true;
  };

  const isActiveContext = captureContext => captureContext && activeContext === captureContext &&
    captureContext.expiresAt > Date.now();
  const isPdfContext = captureContext => isActiveContext(captureContext) &&
    captureContext.channel === 'attachment' && captureContext.kind === 'file' &&
    (captureContext.mimeType === 'application/pdf' ||
      (isGenericType(captureContext.mimeType) && /[.]pdf$/i.test(filenameKey(captureContext.filename))));
  const isLocalPdfUrl = url => typeof url === 'string' &&
    (/^blob:/i.test(url) || /^data:application[/]pdf(?:[;,])/i.test(url));

  const readPreviewBlob = async (response, captureContext) => {
    const length = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(length) && length > MAX_CAPTURE_BYTES) return null;
    // Stop chunked local responses at the same limit even without Content-Length.
    if (!response.body?.getReader) return response.blob();
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (!isPdfContext(captureContext) || (!done && (size += value.byteLength) > MAX_CAPTURE_BYTES)) {
          await reader.cancel();
          return null;
        }
        if (done) break;
        chunks.push(value);
      }
      return new Blob(chunks, { type: response.headers?.get?.('content-type') || '' });
    } finally {
      reader.releaseLock?.();
    }
  };

  // Preview ownership comes only from an exact DOM binding or deliberate local
  // navigation during the PDF capture. Creating/prefetching a PDF is insufficient.
  const bindPreview = async (captureContext, url, filename = '') => {
    if (!isPdfContext(captureContext) || !isLocalPdfUrl(url)) return;
    if (filename && captureContext.filename && filenameKey(filename) !== filenameKey(captureContext.filename)) return;
    cleanup();
    const retained = records.get(url);
    if (retained && (retained.channel !== 'attachment' || retained.kind !== 'file' ||
        retained.contextKey !== captureContext.contextKey || retained.captureContext !== captureContext)) return;
    try {
      let blob = retained?.blob;
      if (!blob) {
        const response = await fetch(url);
        if (!isPdfContext(captureContext) || !response.ok) return;
        blob = await readPreviewBlob(response, captureContext);
      }
      if (!isPdfContext(captureContext) || !(blob instanceof Blob) || !blob.size ||
          blob.size > MAX_CAPTURE_BYTES) return;
      const type = normalizeType(blob.type);
      if (type !== 'application/pdf' && !isGenericType(type)) return;
      if (!(await blob.slice(0, 5).text()).startsWith('%PDF-')) return;
      // Header reads and fetches can finish after cancellation, expiry, or a new
      // capture with even the same key. Never transfer that evidence forward.
      if (!isPdfContext(captureContext) || (retained && records.get(url) !== retained)) return;
      rememberBlob(blob, url, captureContext, filename || captureContext.filename, true);
    } catch (_) {
      // Preview capture must not change the page's normal navigation behavior.
    }
  };

  // WhatsApp loads decrypted documents and videos through its Cache API
  // media store. Watching that store covers builds whose PDF preview is drawn
  // by pdf.js in a canvas (no blob URL, no iframe) and whose attachment is not
  // represented by an anchor download. This is a fallback; the content script
  // normally reads the same store directly by message file hash.
  const isCacheCaptureContext = captureContext => isActiveContext(captureContext) &&
    (captureContext.channel === 'video' ||
      (captureContext.channel === 'attachment' && ['file', 'audio'].includes(captureContext.kind)));

  const requestUrl = request => typeof request === 'string' ? request : (request?.url || '');

  const looksLikeVideo = async blob => {
    const type = normalizeType(blob.type);
    if (type.startsWith('video/')) return true;
    if (!isGenericType(type)) return false;
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (header.length < 8) return false;
    const ascii = (start, end) => String.fromCharCode(...header.slice(start, end));
    return ascii(4, 8) === 'ftyp' || ascii(4, 8) === 'moov' || ascii(4, 8) === 'mdat' ||
      (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) ||
      ascii(0, 4) === 'RIFF' || ascii(0, 4) === 'OggS';
  };

  const captureCacheResponse = async (response, request) => {
    const captureContext = activeContext;
    if (!response || !isCacheCaptureContext(captureContext)) return;
    try {
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > MAX_CAPTURE_BYTES) return;
      const blob = await response.blob();
      if (!isActiveContext(captureContext) || !(blob instanceof Blob) ||
          !blob.size || blob.size > MAX_CAPTURE_BYTES) return;
      const type = normalizeType(blob.type);
      if (captureContext.channel === 'video') {
        if (!(await looksLikeVideo(blob))) return;
      } else {
        if (/^text\/html\b/i.test(type)) return;
        if (isPdfContext(captureContext) && !(await blob.slice(0, 5).text()).startsWith('%PDF-')) return;
        if (!acceptsBlob(blob, captureContext, captureContext.filename)) return;
      }
      if (!isActiveContext(captureContext)) return;
      const url = String(requestUrl(request) || ('cache-capture:' + Date.now())).slice(0, 4096);
      rememberBlob(blob, url, captureContext, captureContext.filename, true);
    } catch (_) {
      // Cache observation must never change the page's own media loading.
    }
  };

  if (typeof Cache !== 'undefined') {
    const originalCacheMatch = Cache.prototype.match;
    Cache.prototype.match = function match(request, options) {
      const result = originalCacheMatch.call(this, request, options);
      if (isCacheCaptureContext(activeContext)) {
        result.then(response => {
          if (!response) return;
          try { void captureCacheResponse(response.clone(), request); } catch (_) { /* ignore */ }
        }).catch(() => {});
      }
      return result;
    };

    const originalCacheMatchAll = Cache.prototype.matchAll;
    Cache.prototype.matchAll = function matchAll(request, options) {
      const result = originalCacheMatchAll.call(this, request, options);
      if (isCacheCaptureContext(activeContext)) {
        result.then(responses => {
          for (const response of responses || []) {
            try { void captureCacheResponse(response.clone(), request); } catch (_) { /* ignore */ }
          }
        }).catch(() => {});
      }
      return result;
    };

    const originalCachePut = Cache.prototype.put;
    Cache.prototype.put = function put(request, response) {
      if (response && isCacheCaptureContext(activeContext)) {
        try { void captureCacheResponse(response.clone(), request); } catch (_) { /* ignore */ }
      }
      return originalCachePut.call(this, request, response);
    };
  }

  if (typeof CacheStorage !== 'undefined') {
    const originalStorageMatch = CacheStorage.prototype.match;
    CacheStorage.prototype.match = function match(request, options) {
      const result = originalStorageMatch.call(this, request, options);
      if (isCacheCaptureContext(activeContext)) {
        result.then(response => {
          if (!response) return;
          try { void captureCacheResponse(response.clone(), request); } catch (_) { /* ignore */ }
        }).catch(() => {});
      }
      return result;
    };
  }

  if (typeof window.open === 'function') {
    const originalOpen = window.open;
    window.open = function open(...args) {
      const url = args[0];
      const captureContext = activeContext;
      const result = originalOpen.apply(this, args);
      if (isPdfContext(captureContext) && isLocalPdfUrl(url)) void bindPreview(captureContext, url);
      return result;
    };
  }

  const originalCreateObjectURL = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function createObjectURL(object) {
    const url = originalCreateObjectURL(object);
    try {
      const captureContext = activeContext?.expiresAt > Date.now() ? activeContext : null;
      // Attachments are retained only within their matching exporter-owned context.
      // Explicit video Blobs retain the legacy global capture behavior.
      if (!rememberBlob(object, url, captureContext) && captureContext?.channel === 'attachment') {
        if (normalizeType(object?.type).startsWith('video/')) rememberBlob(object, url, null);
      }
    } catch (error) {
      console.debug('WhatsApp AI media hook could not retain a Blob', error);
    }
    return url;
  };

  // Consume only exporter-owned local downloads; normal navigation and remote
  // downloads continue through the browser unchanged.
  if (typeof HTMLAnchorElement !== 'undefined') {
    const originalAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function click() {
      const captureContext = activeContext?.expiresAt > Date.now() ? activeContext : null;
      const href = this.href || this.getAttribute('href') || '';
      const isCapturableUrl = /^blob:/i.test(href) || (captureContext?.channel === 'attachment'
        ? /^data:(?:application|audio)[/]/i.test(href)
        : /^data:video[/]/i.test(href));
      const isDownload = this.hasAttribute?.('download') || Boolean(this.download);
      if (!isDownload && !captureContext?.anchorConsumed && isPdfContext(captureContext) && isLocalPdfUrl(href)) {
        const result = originalAnchorClick.call(this);
        void bindPreview(captureContext, href);
        return result;
      }
      if (!captureContext || captureContext.anchorConsumed || !isDownload || !isCapturableUrl) {
        return originalAnchorClick.call(this);
      }

      const downloadName = String(this.download || '').slice(0, 1024);
      const anchorName = filenameKey(downloadName) === 'true' ? '' : downloadName;
      if (captureContext.channel === 'attachment' && filenameKey(captureContext.filename) && filenameKey(anchorName) &&
          filenameKey(captureContext.filename) !== filenameKey(anchorName)) {
        return originalAnchorClick.call(this);
      }
      const filename = anchorName || captureContext.filename || '';
      const retained = records.get(href);
      if (retained && (retained.channel !== captureContext.channel || retained.kind !== captureContext.kind ||
          !acceptsBlob(retained.blob, captureContext, filename))) {
        return originalAnchorClick.call(this);
      }
      captureContext.anchorConsumed = true;
      captureContext.downloadUrl = href;
      if (retained?.blob) {
        rememberBlob(retained.blob, href, captureContext, filename);
        return;
      }

      const anchor = this;
      fetch(href).then(response => {
        if (!response.ok) throw new Error('Media download failed with ' + response.status);
        const contentLength = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(contentLength) && contentLength > MAX_CAPTURE_BYTES) {
          throw new Error('Media download exceeds the capture limit');
        }
        return response.blob();
      }).then(blob => {
        // Never attach a delayed response to a newer or already-ended capture.
        if (activeContext !== captureContext || captureContext.expiresAt <= Date.now() ||
            !rememberBlob(blob, href, captureContext, filename)) originalAnchorClick.call(anchor);
      }).catch(() => originalAnchorClick.call(anchor));
    };
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (!message || message.source !== CONTENT_SOURCE) return;

    cleanup();
    if (message.type === 'ping-media-hook') {
      post({ type: 'hook-ready' });
      return;
    }

    if (message.type === 'begin-video-capture' || message.type === 'begin-attachment-capture') {
      if (activeContext?.expiresAt > Date.now()) return;
      const channel = message.type === 'begin-attachment-capture' ? 'attachment' : 'video';
      const kind = channel === 'video' ? 'video' : message.kind;
      if (channel === 'attachment' && kind !== 'file' && kind !== 'audio') return;
      const contextKey = String(message.contextKey || '').slice(0, 256);
      if (!contextKey) return;
      activeContext = {
        channel,
        kind,
        contextKey,
        filename: String(message.filename || '').slice(0, 1024),
        mimeType: normalizeType(message.mimeType).slice(0, 256),
        expiresAt: Date.now() + CAPTURE_TTL_MS,
        anchorConsumed: false
      };
      post({ type: 'capture-ready', contextKey, channel, kind });
      return;
    }

    if (message.type === 'end-video-capture' || message.type === 'end-attachment-capture') {
      const channel = message.type === 'end-attachment-capture' ? 'attachment' : 'video';
      if (activeContext?.channel === channel &&
          (!message.contextKey || activeContext.contextKey === message.contextKey)) activeContext = null;
      return;
    }

    if (message.type === 'bind-attachment-preview') {
      if (message.kind === 'file' && message.contextKey === activeContext?.contextKey) {
        void bindPreview(activeContext, message.url, typeof message.filename === 'string' ? message.filename.slice(0, 1024) : '');
      }
      return;
    }

    if (message.type === 'request-video-blob' || message.type === 'request-attachment-blob') {
      const channel = message.type === 'request-attachment-blob' ? 'attachment' : 'video';
      const kind = channel === 'video' ? 'video' : message.kind;
      if (channel === 'attachment' && kind !== 'file' && kind !== 'audio') return;
      const requestId = String(message.requestId || '').slice(0, 256);
      if (!requestId) return;
      const request = {
        channel,
        kind,
        requestId,
        contextKey: String(message.contextKey || '').slice(0, 256),
        url: String(message.url || '').slice(0, 4096),
        urls: Array.isArray(message.urls)
          ? message.urls.slice(0, 20).map(url => String(url).slice(0, 4096))
          : []
      };
      const key = channel + ':' + requestId;
      pendingRequests.delete(key);
      const record = findRecord(request);
      if (!respondWithRecord(requestId, record)) {
        while (pendingRequests.size >= MAX_PENDING_REQUESTS) {
          pendingRequests.delete(pendingRequests.keys().next().value);
        }
        pendingRequests.set(key, {
          ...request,
          expiresAt: Date.now() + Math.min(Number(message.timeoutMs) || REQUEST_TTL_MS, REQUEST_TTL_MS)
        });
      }
      return;
    }

    if (message.type === 'cancel-video-request' || message.type === 'cancel-attachment-request') {
      const channel = message.type === 'cancel-attachment-request' ? 'attachment' : 'video';
      pendingRequests.delete(channel + ':' + String(message.requestId || '').slice(0, 256));
    }
  });

  post({ type: 'hook-ready' });
})();
