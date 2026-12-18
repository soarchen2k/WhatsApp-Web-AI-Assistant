import JSZip from 'jszip';
import { Document, HeadingLevel, ImageRun, Packer, Paragraph, TextRun } from 'docx';
import {
  MESSAGE_CACHE_MAX_BYTES_PER_CHAT,
  MESSAGE_CACHE_TOTAL_BUDGET_BYTES,
  MEDIA_CACHE_MAX_ASSET_BYTES,
  MEDIA_CACHE_TOTAL_BUDGET_BYTES,
  chooseOldestEvictions,
  createBoundedMessageEnvelope,
  getSerializedByteLength,
  planMediaEvictions
} from './src/cache-policy.mjs';
import { chooseBestAttachmentRenditions, inferAttachmentKind, safeAttachmentFilename } from './src/media-policy.mjs';
import {
  DATE_CONFIDENCE,
  getLastClock,
  inferMissingDates,
  isClockLabel,
  mergeKeyOrder,
  parseClock,
  replaceTimestampDate,
  sortByTime
} from './src/message-policy.mjs';

// Content script that runs on WhatsApp Web
// Prevent multiple injections
if (window.whatsappAILoaded) {
  console.log('WhatsApp AI already loaded');
} else {
  window.whatsappAILoaded = true;

// Shorthand for chrome.i18n.getMessage with a fallback to the key itself
function t(key, subs) {
  return chrome.i18n.getMessage(key, subs) || key;
}

// Keep the model and endpoint in one place so generation and the connection
// test cannot drift apart when Google retires a model.
const GEMINI_MODEL = 'gemini-3.5-flash';
const GEMINI_GENERATE_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
// Versioned deliberately: earlier cache records used unstable DOM-based keys
// and could be duplicated after WhatsApp re-rendered a conversation.
const MESSAGE_CACHE_SCHEMA_VERSION = 3;
const MEDIA_HOOK_SOURCE = 'whatsapp-ai-media-hook';
const MEDIA_CONTENT_SOURCE = 'whatsapp-ai-content';
const MEDIA_DATABASE_NAME = 'whatsapp-ai-export-media';
const MEDIA_DATABASE_VERSION = 2;
const MEDIA_STORE_NAME = 'assets';
const MEDIA_METADATA_STORE_NAME = 'asset-metadata';
// Large camera originals can freeze WhatsApp while docx hashes and compresses
// every byte. Word receives optimized copies and stops adding media only after
// this bounded in-document budget; conversation text is never truncated.
const WORD_MEDIA_BUDGET_BYTES = 32 * 1024 * 1024;
const WORD_IMAGE_MAX_DIMENSION = 1280;
const MEDIA_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MEDIA_PURGE_INTERVAL_MS = 60 * 60 * 1000;

class WhatsAppAI {
  constructor() {
    this.apiKey = '';
    this.systemInstructions = '';
    this.aiProvider = 'gemini';
    this.deepseekApiKey = '';
    this.deepseekModel = 'deepseek-v4-flash';
    this.messageCache = new Map(); // Local cache for messages
    this.chatId = null; // Current chat identifier
    this.chatSwitchObserver = null;
    this.chatSwitchTimer = null;
    this.chatLoadSequence = 0;
    this.pendingChatId = null;
    this.isSwitchingChat = false;
    this.scrollContainer = null;
    this.scrollHandler = null;
    this.cacheSaveTimer = null;
    this.historySync = null;
    this.historySyncSequence = 0;
    this.exportProgressNotification = null;
    this.mediaHookReady = false;
    this.pendingVideoCaptureRequests = new Map();
    this.videoCaptureSequence = 0;
    this.videoBlobCache = new Map();
    this.historyVideoCaptureAttempts = new Map();
    this.mediaAttachmentKeys = new WeakMap();
    this.mediaAttachmentSequence = 0;
    this.mediaDatabasePromise = null;
    // WhatsApp keeps the decrypted original of every locally available
    // message in its own IndexedDB metadata store and a Cache API store. Those
    // two stores are authoritative: unlike the rendered bubble, they still
    // expose PDF/DOCX files, every member of a media album, and messages whose
    // DOM node has already been recycled by the virtual list.
    this.whatsappModelDb = null;
    this.whatsappModelDbPromise = null;
    this.whatsappModelDbDisabled = false;
    this.whatsappModelDbRetryAt = 0;
    this.whatsappRecordCache = new Map();
    this.whatsappAlbumCache = new Map();
    this.whatsappMediaCachePromise = null;
    this.whatsappMediaCacheDisabled = false;
    this.whatsappMediaCacheRetryAt = 0;
    this.whatsappDecryptedMediaCache = new Map();
    this.cacheStorageWarningsShown = new Set();
    this.shortDateOrder = null;
    this.setupMediaCaptureBridge();
    this.init();
  }

  setupMediaCaptureBridge() {
    window.addEventListener('message', event => {
      if (event.source !== window || event.origin !== location.origin) return;
      const message = event.data;
      if (!message || message.source !== MEDIA_HOOK_SOURCE) return;

      if (message.type === 'capture-ready') {
        const ready = this.pendingCaptureContexts?.get(message.contextKey);
        if (ready) { this.pendingCaptureContexts.delete(message.contextKey); ready(); }
        return;
      }
      if (message.type === 'hook-ready') {
        this.mediaHookReady = true;
        return;
      }

      // Capture replies are request-scoped; unsolicited prefetch announcements
      // must not overwrite a verified attachment in the cache.
      // The MAIN-world hook sees WhatsApp's decrypted Blob before its temporary
      // object URL is revoked. Retain context-tagged videos immediately instead
      // of relying solely on a second /stream/video request, which is not
      // consistently reusable for every historical message.
      if (message.type === 'video-available' || message.type === 'attachment-available') return;

      if (!['video-blob', 'attachment-blob'].includes(message.type) || !message.requestId) return;
      const pending = this.pendingVideoCaptureRequests.get(message.requestId);
      if (!pending || (pending.kind && (message.type !== 'attachment-blob' || message.kind !== pending.kind || message.contextKey !== pending.contextKey))) return;
      this.pendingVideoCaptureRequests.delete(message.requestId);
      clearTimeout(pending.timer);

      if (message.blob instanceof Blob && message.blob.size >= (pending.kind === 'file' ? 1 : 128)) {
        pending.resolve({
          blob: message.blob,
          src: message.url || '',
          mimeType: message.mimeType || message.blob.type || (message.type === 'video-blob' ? 'video/mp4' : ''),
          filename: message.filename || ''
        });
      } else {
        pending.resolve(null);
      }
    });

    window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'ping-media-hook' }, location.origin);
  }

  async init() {
    // Keep API keys on this device. Older releases stored them in sync storage;
    // migrate those values once without forcing existing users to re-enter them.
    const [settings, localSecrets] = await Promise.all([
      chrome.storage.sync.get([
        'geminiApiKey', 'systemInstructions', 'aiProvider', 'deepseekApiKey', 'deepseekModel'
      ]),
      chrome.storage.local.get(['geminiApiKey', 'deepseekApiKey'])
    ]);
    this.apiKey = localSecrets.geminiApiKey || settings.geminiApiKey || '';
    this.systemInstructions = settings.systemInstructions || t('defaultSystemInstructions');
    this.aiProvider = settings.aiProvider || 'gemini';
    this.deepseekApiKey = localSecrets.deepseekApiKey || settings.deepseekApiKey || '';
    this.deepseekModel = settings.deepseekModel || 'deepseek-v4-flash';
    if (settings.geminiApiKey || settings.deepseekApiKey) {
      try {
        await chrome.storage.local.set({
          geminiApiKey: this.apiKey,
          deepseekApiKey: this.deepseekApiKey
        });
        await chrome.storage.sync.remove(['geminiApiKey', 'deepseekApiKey']);
      } catch (error) {
        console.error('Unable to migrate API keys to local storage:', error);
        this.showCacheStorageWarning('warnCacheStorageFailed');
      }
    }

    void this.purgeExpiredPersistentMedia();
    setInterval(() => this.purgeExpiredPersistentMedia(), MEDIA_PURGE_INTERVAL_MS);

    // Initialize chat tracking before scanning the conversation. This prevents a
    // late cache load from replacing messages that were just scanned.
    await this.initializeChatTracking();
    
    // Wait for WhatsApp to load
    this.waitForWhatsApp();
  }

  async initializeChatTracking() {
    await this.switchToChat(this.getCurrentChatId(), true);
    this.setupChatChangeMonitoring();
    this.setupScrollMonitoring();
  }

  getCurrentChatId() {
    // WhatsApp normally exposes a stable data-id on the selected chat-list item.
    // Prefer it over a display name so two chats with the same title never share
    // a cache. The title is only a fallback for WhatsApp DOM variants that don't
    // expose this identifier.
    const activeChatSelectors = [
      '#pane-side [aria-selected="true"]',
      '[data-testid="chat-list"] [aria-selected="true"]',
      '[role="listbox"] [aria-selected="true"]'
    ];

    for (const selector of activeChatSelectors) {
      const activeChat = document.querySelector(selector);
      if (!activeChat) continue;

      const chatElement = activeChat.closest('[data-id], [data-jid], [data-chat-id]') || activeChat;
      for (const attribute of ['data-id', 'data-jid', 'data-chat-id']) {
        const value = chatElement.getAttribute(attribute);
        if (value) return `id:${value}`;
      }
    }

    // Try to get an identifier from the active conversation header before
    // falling back to the visible title.
    const chatTitle = document.querySelector('[data-testid="conversation-info-header-chat-title"]') ||
                     document.querySelector('header span[title]') ||
                     document.querySelector('header span[dir="auto"]');
    
    if (chatTitle) {
      const headerElement = chatTitle.closest('[data-id], [data-jid], [data-chat-id]') || chatTitle;
      for (const attribute of ['data-id', 'data-jid', 'data-chat-id']) {
        const value = headerElement.getAttribute(attribute);
        if (value) return `id:${value}`;
      }

      const title = chatTitle.textContent?.trim();
      if (title) return `title:${title}`;
    }
    
    return 'no-active-chat';
  }

  getCacheKey(chatId = this.chatId) {
    return `whatsapp_messages_v${MESSAGE_CACHE_SCHEMA_VERSION}_${encodeURIComponent(chatId)}`;
  }

  showCacheStorageWarning(messageKey) {
    if (this.cacheStorageWarningsShown.has(messageKey)) return;
    this.cacheStorageWarningsShown.add(messageKey);
    console.warn(t(messageKey));
    if (document.body) this.showNotification(t(messageKey), 'warning');
  }

  openMediaDatabase() {
    if (this.mediaDatabasePromise) return this.mediaDatabasePromise;
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);

    this.mediaDatabasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(MEDIA_DATABASE_NAME, MEDIA_DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        const store = database.objectStoreNames.contains(MEDIA_STORE_NAME)
          ? request.transaction.objectStore(MEDIA_STORE_NAME)
          : database.createObjectStore(MEDIA_STORE_NAME, { keyPath: 'key' });
        const metadataStore = database.objectStoreNames.contains(MEDIA_METADATA_STORE_NAME)
          ? request.transaction.objectStore(MEDIA_METADATA_STORE_NAME)
          : database.createObjectStore(MEDIA_METADATA_STORE_NAME, { keyPath: 'key' });
        if (!store.indexNames.contains('chatId')) store.createIndex('chatId', 'chatId', { unique: false });
        if (!store.indexNames.contains('messageKey')) store.createIndex('messageKey', 'messageKey', { unique: false });
        if (request.oldVersion < 2) {
          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const { key, size, updatedAt } = cursor.value;
            metadataStore.put({ key, size: size || 0, updatedAt: updatedAt || 0 });
            cursor.continue();
          };
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Unable to open the media database'));
      request.onblocked = () => reject(new Error('The media database upgrade was blocked'));
    }).catch(error => {
      console.warn('Persistent media cache is unavailable:', error);
      this.mediaDatabasePromise = null;
      return null;
    });
    return this.mediaDatabasePromise;
  }

  getPersistentMediaMetadata(database) {
    return new Promise((resolve, reject) => {
      const request = database.transaction(MEDIA_METADATA_STORE_NAME, 'readonly')
        .objectStore(MEDIA_METADATA_STORE_NAME)
        .getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
  }

  getPersistentMessageKey(message, chatId = message?.chatId || this.chatId) {
    const chatKey = chatId || 'no-chat';
    const savedKey = message?.persistentMessageKey;
    // Legacy fallbacks lacked media identity and must not be reused.
    if (savedKey && (savedKey.startsWith(chatKey + '|id:') || savedKey.startsWith(chatKey + '|fallback:v2:'))) return savedKey;
    const domId = message?.element instanceof Element ? this.getStableMessageId(message.element) : '';
    const identity = message?.messageId || domId
      ? 'id:' + (message.messageId || domId)
      : 'fallback:v2:' + this.hashMediaIdentity(this.createMessageId(message));
    const key = chatKey + '|' + identity;
    if (message) message.persistentMessageKey = key;
    return key;
  }


  hashMediaIdentity(value) {
    let hash = 2166136261;
    for (const character of String(value)) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
    return (hash >>> 0).toString(36) + '-' + String(value).length;
  }

  getPersistentMediaIdentity(media, index = null) {
    if (media?.stableAttachmentId) return 'id:' + this.hashMediaIdentity(media.stableAttachmentId);
    if (media?.kind !== 'image') {
      const filename = String(media?.filename || '').trim().toLowerCase();
      if (filename) return 'filename:' + this.hashMediaIdentity(filename) + (Number.isInteger(index) ? '|index:' + index : '');
      if (Number.isInteger(index)) return 'index:' + index;
      const source = String(media?.src || '');
      if (source && !/^(?:blob:|persistent:)/i.test(source)) return 'src:' + this.hashMediaIdentity(source);
      if (media?.attachmentKey) return 'attachment:' + this.hashMediaIdentity(media.attachmentKey);
    }
    if (media?.src && !String(media.src).startsWith('persistent:')) return 'src:' + this.hashMediaIdentity(media.src);
    if (media?.attachmentKey) return 'attachment:' + this.hashMediaIdentity(media.attachmentKey);
    return 'index:' + index;
  }

  getMediaScopedIdentity(media, index = null) {
    return (media?.role || 'attachment') + ':' + (media?.kind || 'unknown') + ':' +
      this.getPersistentMediaIdentity(media, index);
  }

  async settleWithin(promise, timeoutMs, fallback = null) {
    let timer = null;
    try {
      return await Promise.race([
        promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs); })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  getWhatsAppChatJid() {
    const chatId = String(this.chatId || '');
    return chatId.startsWith('id:') ? chatId.slice(3) : '';
  }

  getWhatsAppMediaKind(record) {
    const type = String(record?.type || '').toLowerCase();
    if (type === 'document') return 'file';
    if (['image', 'sticker'].includes(type)) return 'image';
    if (['video', 'gif'].includes(type)) return 'video';
    if (['ptt', 'audio', 'voice'].includes(type)) return 'audio';
    return '';
  }

  canDirectDownloadWhatsAppMedia(media) {
    const mediaKey = media?.mediaKey || media?.localMediaKey;
    const url = media?.deprecatedMms3Url || media?.localMmsUrl ||
      media?.directPath || media?.localDirectPath;
    return Boolean(mediaKey && url);
  }

  normalizeWhatsAppMediaFilename(record) {
    return String(record?.filename || '')
      .normalize('NFC')
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  compactWhatsAppMessageRecord(record) {
    if (!record) return null;
    return {
      id: record.id,
      internalId: record.internalId,
      type: record.type,
      filename: record.filename,
      mimetype: record.mimetype,
      filehash: record.filehash,
      encFilehash: record.encFilehash,
      mediaKey: record.mediaKey,
      directPath: record.directPath,
      deprecatedMms3Url: record.deprecatedMms3Url,
      size: record.size,
      pageCount: record.pageCount,
      width: record.width,
      height: record.height,
      duration: record.duration,
      t: record.t,
      from: record.from,
      to: record.to,
      author: record.author,
      messageRangeIndex: record.messageRangeIndex
    };
  }

  getWhatsAppMessageStanza(value, chatJid = '') {
    let key = String(value || '').trim().replace(/^id:/, '');
    if (!key) return '';
    if (/^(?:true|false)_/.test(key)) {
      key = key.replace(/^(?:true|false)_/, '');
      if (chatJid && key.startsWith(chatJid + '_')) key = key.slice(chatJid.length + 1);
      else if (!chatJid) key = key.split('_').slice(1).join('_'); // drop an unknown chat JID
      return key.split('_')[0] || '';
    }
    return key;
  }

  async getWhatsAppModelDatabase() {
    if (this.whatsappModelDb?.objectStoreNames?.contains('message')) return this.whatsappModelDb;
    if (this.whatsappModelDbDisabled) {
      if (Date.now() < (this.whatsappModelDbRetryAt || 0)) return null;
      // WhatsApp creates these stores lazily during login. A provisional miss
      // must not disable local media recovery for the rest of the session.
      this.whatsappModelDbDisabled = false;
      this.whatsappModelDbPromise = null;
    }
    if (typeof indexedDB === 'undefined') return null;
    if (this.whatsappModelDbPromise) return this.whatsappModelDbPromise;
    this.whatsappModelDbPromise = (async () => {
      try {
        if (typeof indexedDB.databases === 'function') {
          const databases = await this.settleWithin(indexedDB.databases(), 1500, null);
          if (Array.isArray(databases) &&
              !databases.some(database => database?.name === 'model-storage')) {
            // Never create an empty model-storage before WhatsApp does.
            this.whatsappModelDbDisabled = true;
            this.whatsappModelDbRetryAt = Date.now() + 30000;
            return null;
          }
        }
        const database = await this.settleWithin(new Promise((resolve, reject) => {
          const request = indexedDB.open('model-storage');
          request.onupgradeneeded = () => {
            // Never create or migrate WhatsApp's database on its behalf.
            try { request.transaction?.abort?.(); } catch (_) { /* ignore */ }
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error || new Error('WhatsApp model storage is unavailable'));
          request.onblocked = () => reject(new Error('WhatsApp model storage is blocked'));
        }), 4000, null);
        if (!database?.objectStoreNames?.contains('message')) {
          try { database?.close?.(); } catch (_) { /* ignore */ }
          this.whatsappModelDbDisabled = true;
          this.whatsappModelDbRetryAt = Date.now() + 30000;
          return null;
        }
        this.whatsappModelDb = database;
        this.whatsappModelDbDisabled = false;
        this.whatsappModelDbRetryAt = 0;
        database.onversionchange = () => {
          try { database.close(); } catch (_) { /* ignore */ }
          this.whatsappModelDb = null;
          this.whatsappModelDbPromise = null;
          this.whatsappRecordCache.clear();
          this.whatsappAlbumCache.clear();
        };
        return database;
      } catch (error) {
        console.debug('WhatsApp local media metadata is unavailable:', error);
        this.whatsappModelDbDisabled = true;
        this.whatsappModelDbRetryAt = Date.now() + 30000;
        return null;
      }
    })();
    return this.whatsappModelDbPromise;
  }

  idbRequest(request, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WhatsApp IndexedDB request timed out')), timeoutMs);
      request.onsuccess = () => { clearTimeout(timer); resolve(request.result); };
      request.onerror = () => { clearTimeout(timer); reject(request.error || new Error('WhatsApp IndexedDB request failed')); };
    });
  }

  async findWhatsAppMessageByScan(stanza) {
    if (!stanza) return null;
    const database = await this.getWhatsAppModelDatabase();
    if (!database) return null;
    const store = database.transaction('message', 'readonly').objectStore('message');
    return this.settleWithin(new Promise(resolve => {
      let visited = 0;
      const request = store.openCursor();
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || visited++ > 20000) { resolve(null); return; }
        const value = cursor.value;
        if (String(value?.id || '').toLowerCase().includes('_' + String(stanza).toLowerCase() + '_')) {
          resolve(value);
          return;
        }
        cursor.continue();
      };
    }), 5000, null);
  }

  async findWhatsAppMessageRecord(message) {
    const database = await this.getWhatsAppModelDatabase();
    if (!database) return null;
    const domId = message?.element instanceof Element ? this.getStableMessageId(message.element) : '';
    const rawKey = String(message?.messageId || domId || '').trim().replace(/^id:/, '');
    if (!rawKey) return null;
    const chatJid = this.getWhatsAppChatJid();
    const stanza = this.getWhatsAppMessageStanza(rawKey, chatJid);
    if (!stanza) return null;

    // A full WhatsApp message id is keyed directly; that is the fastest path.
    if (/^(?:true|false)_/.test(rawKey)) {
      try {
        const record = await this.idbRequest(database.transaction('message', 'readonly').objectStore('message').get(rawKey));
        if (record) return record;
      } catch (_) { /* fall through to the key range lookup */ }
    }

    if (chatJid) {
      const directions = message?.type === 'outgoing' ? ['true', 'false'] : ['false', 'true'];
      for (const direction of directions) {
        const lower = direction + '_' + chatJid + '_' + stanza + '_';
        const upper = lower + '\uffff';
        try {
          const range = IDBKeyRange.bound(lower, upper);
          const records = await this.idbRequest(database.transaction('message', 'readonly').objectStore('message').getAll(range));
          if (records?.length) return records[0];
        } catch (error) {
          console.debug('Unable to query WhatsApp message by key range:', error);
        }
      }
      // A chat-list JID can differ from the record's serialized chat JID after
      // WhatsApp's LID migration. Stanza ids are unique, so use them as the
      // final fallback rather than giving up on the document.
      return this.findWhatsAppMessageByScan(stanza);
    }
    return this.findWhatsAppMessageByScan(stanza);
  }

  async getWhatsAppMessageRecord(message) {
    const domId = message?.element instanceof Element ? this.getStableMessageId(message.element) : '';
    const key = String(message?.messageId || domId || '').trim().replace(/^id:/, '');
    if (!key) return null;
    const cacheKey = String(this.chatId || '') + '|' + key;
    if (this.whatsappRecordCache.has(cacheKey)) return this.whatsappRecordCache.get(cacheKey);
    const pending = this.findWhatsAppMessageRecord(message).catch(error => {
      console.debug('Unable to resolve WhatsApp message metadata:', error);
      return null;
    });
    this.whatsappRecordCache.set(cacheKey, pending);
    const record = this.compactWhatsAppMessageRecord(await pending);
    this.whatsappRecordCache.set(cacheKey, record);
    return record;
  }

  async getWhatsAppAlbumMembers(record) {
    if (!record?.id || record.type !== 'album') return [];
    if (this.whatsappAlbumCache.has(record.id)) return this.whatsappAlbumCache.get(record.id);
    const database = await this.getWhatsAppModelDatabase();
    if (!database) return [];
    const pending = (async () => {
      let associations = [];
      try {
        associations = await this.idbRequest(database.transaction('message-association', 'readonly')
          .objectStore('message-association').index('parentMsgKey').getAll(record.id));
      } catch (error) {
        console.debug('Unable to read WhatsApp album associations:', error);
      }
      let keys = (associations || [])
        .filter(association => !association.associationType || /album/i.test(String(association.associationType)))
        .map(association => association.msgKey)
        .filter(Boolean);
      if (!keys.length) {
        try {
          const history = await this.idbRequest(database.transaction('message-history', 'readonly')
            .objectStore('message-history').index('parentMsgKey').getAll(record.id));
          keys = (history || []).map(item => item.msgKey).filter(Boolean);
        } catch (_) { /* older WhatsApp builds may not expose this store */ }
      }
      keys = [...new Set(keys)];
      if (!keys.length) return [];
      const transaction = database.transaction('message', 'readonly');
      const store = transaction.objectStore('message');
      // Queue every get before yielding so the transaction stays active.
      const requests = keys.map(key => this.idbRequest(store.get(key)));
      const records = (await Promise.all(requests))
        .filter(Boolean)
        .map(record => this.compactWhatsAppMessageRecord(record));
      records.sort((first, second) =>
        (Number(first.t) || 0) - (Number(second.t) || 0) ||
        String(first.id || '').localeCompare(String(second.id || ''))
      );
      return records;
    })().catch(error => {
      console.debug('Unable to read WhatsApp album members:', error);
      return [];
    });
    this.whatsappAlbumCache.set(record.id, pending);
    const members = await pending;
    this.whatsappAlbumCache.set(record.id, members);
    return members;
  }

  createWhatsAppLocalMediaItem(record, kind, index, extra = {}) {
    const filehash = String(record?.filehash || '');
    const filename = this.normalizeWhatsAppMediaFilename(record);
    const identity = filehash || String(record?.id || '');
    return {
      kind,
      role: 'attachment',
      index,
      filename,
      mimeType: String(record?.mimetype || '').split(';', 1)[0].trim().toLowerCase(),
      src: 'whatsapp-cache:' + identity,
      localFilehash: filehash,
      localEncFilehash: String(record?.encFilehash || ''),
      localMediaKey: String(record?.mediaKey || ''),
      localDirectPath: String(record?.directPath || ''),
      localMmsUrl: String(record?.deprecatedMms3Url || ''),
      localSize: Number(record?.size) || 0,
      attachmentKey: 'wa:' + identity,
      stableAttachmentId: 'wa:' + identity,
      renditionGroupId: kind + ':index:' + index,
      requiresDownload: true,
      ...extra
    };
  }

  async getWhatsAppLocalMedia(message) {
    if (this.whatsappModelDbDisabled || typeof indexedDB === 'undefined') return null;
    if (!message?.mediaHint && !message?.media?.length && !message?.mediaRefs?.length &&
        !message?.exportMedia?.length && !message?.albumManifest?.expected) return null;
    const record = await this.getWhatsAppMessageRecord(message);
    if (!record) return null;
    if (record.type === 'album') {
      const members = await this.getWhatsAppAlbumMembers(record);
      if (!members.length) return null;
      const indexes = { image: 0, video: 0, audio: 0, file: 0 };
      const items = [];
      for (const member of members) {
        const kind = this.getWhatsAppMediaKind(member);
        if (!kind || !member.filehash) continue;
        const index = indexes[kind] || 0;
        indexes[kind] = index + 1;
        items.push(this.createWhatsAppLocalMediaItem(member, kind, index, {
          isAlbumItem: true,
          albumPosition: items.length
        }));
      }
      if (!items.length) return null;
      // If every member has been evicted from WhatsApp's decrypted cache and
      // no member carries a media key/direct URL, the rendered gallery remains
      // the only usable source.
      const cachedSamples = await Promise.all(items.map(item =>
        this.hasWhatsAppCachedMedia(item.localFilehash)
      ));
      const canDownload = items.some(item => this.canDirectDownloadWhatsAppMedia(item));
      if (!cachedSamples.some(Boolean) && !canDownload) return null;
      return {
        authoritative: true,
        kind: 'album',
        mediaHint: items.some(item => item.kind === 'video') ? 'video' : 'image',
        items,
        albumSummary: {
          expected: items.length,
          observed: items.length,
          captured: 0,
          skipped: 0,
          complete: false,
          reason: '',
          badgeText: '',
          source: 'indexeddb'
        }
      };
    }
    const kind = this.getWhatsAppMediaKind(record);
    if (!kind || !record.filehash) return null;
    const item = this.createWhatsAppLocalMediaItem(record, kind, 0);
    // Images and videos are only authoritative when the decrypted original is
    // actually present. If WhatsApp evicted it, the rendered bubble remains a
    // better source than a media descriptor with no bytes.
    if (kind === 'image' || kind === 'video') {
      // Check for the entry without materializing the body. Full videos can be
      // large and collectMediaAssets reads the bytes only when they are needed.
      // If the decrypted cache was evicted, the signed CDN URL plus media key
      // can still retrieve and decrypt the original.
      const cached = await this.hasWhatsAppCachedMedia(record.filehash);
      if (!cached && !this.canDirectDownloadWhatsAppMedia(item)) {
        return { authoritative: false, kind, items: [], record };
      }
      return { authoritative: true, kind, mediaHint: kind, items: [item] };
    }
    return { authoritative: true, kind, mediaHint: kind, items: [item] };
  }

  async getWhatsAppMediaCache() {
    if (this.whatsappMediaCachePromise) return this.whatsappMediaCachePromise;
    if (this.whatsappMediaCacheDisabled) {
      if (Date.now() < (this.whatsappMediaCacheRetryAt || 0)) return null;
      this.whatsappMediaCacheDisabled = false;
      this.whatsappMediaCachePromise = null;
    }
    if (typeof caches === 'undefined') return null;
    const pending = (async () => {
      try {
        const names = await this.settleWithin(caches.keys(), 2000, []);
        const preferred = ['lru-media-array-buffer-cache'].concat(
          (names || []).filter(name => /lru-media.*array-buffer|media.*array-buffer/i.test(name))
        );
        for (const name of preferred) {
          if (!names.includes(name)) continue;
          return await caches.open(name);
        }
        return null;
      } catch (error) {
        console.debug('Unable to open the WhatsApp media cache:', error);
        return null;
      }
    })();
    this.whatsappMediaCachePromise = pending;
    const cache = await pending;
    if (!cache) {
      // WhatsApp may create the cache after the first message is opened. Do
      // not pin a permanent miss, but do throttle repeated empty lookups.
      this.whatsappMediaCachePromise = null;
      this.whatsappMediaCacheDisabled = true;
      this.whatsappMediaCacheRetryAt = Date.now() + 30000;
    } else {
      this.whatsappMediaCacheDisabled = false;
      this.whatsappMediaCacheRetryAt = 0;
    }
    return cache;
  }

  async findWhatsAppCachedResponse(filehash) {
    if (!filehash) return null;
    const cache = await this.getWhatsAppMediaCache();
    if (!cache) return null;
    const expected = 'https://_media_cache_v2_.whatsapp.com/lru-media-array-buffer-cache_' + encodeURIComponent(filehash);
    try {
      let response = await this.settleWithin(cache.match(expected), 5000, null);
      if (!response) {
        // Older cache entries can use a slightly different URL escaping. The
        // cache is small, so compare the decoded hash once instead of guessing.
        const keys = await this.settleWithin(cache.keys(), 3000, []);
        const match = (keys || []).find(request => {
          const url = String(request?.url || '');
          const marker = 'lru-media-array-buffer-cache_';
          const position = url.lastIndexOf(marker);
          if (position < 0) return false;
          try {
            return decodeURIComponent(url.slice(position + marker.length)) === filehash;
          } catch (_) {
            return false;
          }
        });
        if (match) response = await this.settleWithin(cache.match(match), 5000, null);
      }
      return response || null;
    } catch (error) {
      console.debug('Unable to locate WhatsApp decrypted media cache entry:', error);
      return null;
    }
  }

  async hasWhatsAppCachedMedia(filehash) {
    const response = await this.findWhatsAppCachedResponse(filehash);
    if (!response) return false;
    // Existence checks must not leave a cache response body stream open.
    try { await response.body?.cancel?.(); } catch (_) { /* ignore */ }
    return true;
  }

  async readWhatsAppCachedMedia(filehash, mimeType = '') {
    const response = await this.findWhatsAppCachedResponse(filehash);
    if (!response) return null;
    try {
      const blob = await response.blob();
      if (!(blob instanceof Blob) || !blob.size) return null;
      return mimeType && blob.type !== mimeType
        ? new Blob([blob], { type: String(mimeType).split(';', 1)[0].trim().toLowerCase() })
        : blob;
    } catch (error) {
      console.debug('Unable to read WhatsApp decrypted media cache:', error);
      return null;
    }
  }

  base64ToBytes(value) {
    const binary = atob(String(value || ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  async sha256Base64(bytes) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    let binary = '';
    for (const byte of digest) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  getWhatsAppMediaKeyInfo(media) {
    const kind = media?.kind || inferAttachmentKind(media);
    if (kind === 'video') return 'WhatsApp Video Keys';
    if (kind === 'image') return 'WhatsApp Image Keys';
    if (kind === 'audio') return 'WhatsApp Audio Keys';
    return 'WhatsApp Document Keys';
  }

  async decryptWhatsAppMediaBytes(encryptedBytes, media) {
    if (typeof crypto === 'undefined' || !crypto.subtle) {
      throw new Error('WebCrypto is unavailable');
    }
    const encrypted = encryptedBytes instanceof Uint8Array ? encryptedBytes : new Uint8Array(encryptedBytes);
    if (encrypted.length < 26) throw new Error('Encrypted WhatsApp media is too short');
    const mediaKey = this.base64ToBytes(media.localMediaKey || media.mediaKey);
    if (mediaKey.length !== 32) throw new Error('Invalid WhatsApp media key');
    const hkdfKey = await crypto.subtle.importKey('raw', mediaKey, 'HKDF', false, ['deriveBits']);
    const expanded = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(this.getWhatsAppMediaKeyInfo(media))
    }, hkdfKey, 112 * 8));
    const iv = expanded.slice(0, 16);
    const cipherKey = expanded.slice(16, 48);
    const macKey = expanded.slice(48, 80);
    const ciphertext = encrypted.subarray(0, encrypted.length - 10);
    const mac = encrypted.subarray(encrypted.length - 10);
    const macInput = new Uint8Array(iv.length + ciphertext.length);
    macInput.set(iv);
    macInput.set(ciphertext, iv.length);
    const hmacKey = await crypto.subtle.importKey('raw', macKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, macInput));
    for (let index = 0; index < 10; index++) {
      if (signature[index] !== mac[index]) throw new Error('WhatsApp media MAC verification failed');
    }
    const aesKey = await crypto.subtle.importKey('raw', cipherKey, { name: 'AES-CBC' }, false, ['decrypt']);
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, ciphertext));
    if (media.localSize && plain.byteLength !== Number(media.localSize)) {
      throw new Error('WhatsApp media size mismatch');
    }
    if (media.localFilehash && await this.sha256Base64(plain) !== media.localFilehash) {
      throw new Error('WhatsApp media hash mismatch');
    }
    return plain;
  }

  cacheWhatsAppDecryptedMedia(key, blob) {
    if (!key || !(blob instanceof Blob)) return;
    if (!this.whatsappDecryptedMediaCache) this.whatsappDecryptedMediaCache = new Map();
    this.whatsappDecryptedMediaCache.set(key, blob);
    let totalBytes = 0;
    for (const value of this.whatsappDecryptedMediaCache.values()) totalBytes += value.size || 0;
    while (this.whatsappDecryptedMediaCache.size > 8 || totalBytes > MEDIA_CACHE_TOTAL_BUDGET_BYTES) {
      const oldestKey = this.whatsappDecryptedMediaCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.whatsappDecryptedMediaCache.get(oldestKey);
      this.whatsappDecryptedMediaCache.delete(oldestKey);
      totalBytes -= oldest?.size || 0;
    }
  }

  async downloadWhatsAppMediaDirect(media) {
    if (!this.canDirectDownloadWhatsAppMedia(media) ||
        typeof fetch === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) return null;
    const hasFullUrl = Boolean(media.localMmsUrl);
    let url = String(media.localMmsUrl || media.localDirectPath || '');
    if (!/^https?:\/\//i.test(url)) {
      url = 'https://mmg.whatsapp.net' + (url.startsWith('/') ? url : '/' + url);
    }
    if (!hasFullUrl && !/[?&]mms3=/.test(url)) {
      url += (url.includes('?') ? '&' : '?') + 'mms3=true';
    }
    if (!/^https:\/\/(?:[a-z0-9-]+\.)*whatsapp\.net(?::\d+)?\//i.test(url)) {
      console.debug('Refusing to download WhatsApp media from an unexpected host:', url);
      return null;
    }
    const cacheKey = String(media.localFilehash || media.localEncFilehash || url);
    const cachedBlob = this.whatsappDecryptedMediaCache?.get(cacheKey);
    if (cachedBlob instanceof Blob) return cachedBlob;
    const controller = new AbortController();
    // Expired signed URLs usually fail immediately; a bounded wait still
    // allows a moderately large original on a slow connection.
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: controller.signal
      });
      if (!response.ok) throw new Error(`WhatsApp media download failed with ${response.status}`);
      const length = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(length) && length > MEDIA_CACHE_MAX_ASSET_BYTES) {
        throw new Error('WhatsApp media download exceeds the cache budget');
      }
      const encrypted = new Uint8Array(await response.arrayBuffer());
      if (!encrypted.byteLength || encrypted.byteLength > MEDIA_CACHE_MAX_ASSET_BYTES) {
        throw new Error('WhatsApp media download returned an invalid size');
      }
      if (media.localEncFilehash && await this.sha256Base64(encrypted) !== media.localEncFilehash) {
        throw new Error('WhatsApp encrypted media hash mismatch');
      }
      const plain = await this.decryptWhatsAppMediaBytes(encrypted, media);
      const mimeType = String(media.mimeType || '').split(';', 1)[0].trim().toLowerCase();
      const blob = new Blob([plain], { type: mimeType || 'application/octet-stream' });
      this.cacheWhatsAppDecryptedMedia(cacheKey, blob);
      return blob;
    } catch (error) {
      console.debug('Unable to download and decrypt WhatsApp media directly:', error);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  getPersistentMediaSlot(media, role = 'attachment', index = 0) {
    return String(role) + '|' + (media?.kind || 'unknown') + '|' + this.getPersistentMediaIdentity(media, index);
  }

  async getPersistentMediaForMessage(message) {
    try {
      const database = await this.openMediaDatabase();
      if (!database) return [];
      const messageKey = this.getPersistentMessageKey(message);
      return await new Promise((resolve, reject) => {
        const request = database.transaction(MEDIA_STORE_NAME, 'readonly')
          .objectStore(MEDIA_STORE_NAME)
          .index('messageKey')
          .getAll(messageKey);
        request.onsuccess = () => resolve((request.result || []).filter(record => record.blob instanceof Blob));
        request.onerror = () => reject(request.error);
      });
    } catch (error) {
      console.warn('Unable to read persistent media:', error);
      return [];
    }
  }

  attachPersistentMediaReference(message, record) {
    const reference = {
      key: record.key,
      slot: record.slot,
      kind: record.kind,
      role: record.role,
      index: record.index,
      attachmentKey: record.attachmentKey || '',
      stableAttachmentId: record.stableAttachmentId || '',
      renditionGroupId: record.renditionGroupId || '',
      isAlbumItem: Boolean(record.isAlbumItem),
      albumPosition: record.albumPosition,
      filename: record.filename || '',
      mimeType: record.mimeType,
      size: record.size,
      isVideoPoster: record.isVideoPoster
    };
    const attach = target => {
      if (!target) return;
      target.persistentMessageKey = record.messageKey;
      const references = Array.isArray(target.mediaRefs) ? target.mediaRefs : [];
      target.mediaRefs = [...references.filter(item => item.key !== record.key), reference];
    };

    attach(message);
    const cached = Array.from(this.messageCache.values()).find(candidate =>
      candidate === message ||
      (message.messageId && candidate.messageId === message.messageId) ||
      candidate.persistentMessageKey === record.messageKey ||
      this.areSameMessage(candidate, message)
    );
    if (cached !== message) attach(cached);
  }

  async persistMediaAsset(message, media, blob, { role = 'attachment', index = 0 } = {}) {
    if (!(blob instanceof Blob) || blob.size < (media?.kind === 'file' ? 1 : 128) || !message) return null;
    if (blob.size > MEDIA_CACHE_MAX_ASSET_BYTES) {
      console.warn('Media file is too large for the local cache:', blob.size);
      return null;
    }
    try {
      const database = await this.openMediaDatabase();
      if (!database) return null;
      const messageKey = this.getPersistentMessageKey(message);
      const slot = this.getPersistentMediaSlot(media, role, index);
      const record = {
        key: `${messageKey}|${slot}`,
        chatId: message.chatId || this.chatId || 'no-chat',
        messageKey,
        slot,
        role,
        index,
        attachmentKey: media?.attachmentKey || '',
        stableAttachmentId: media?.stableAttachmentId || '',
        renditionGroupId: media?.renditionGroupId || '',
        isAlbumItem: Boolean(media?.isAlbumItem),
        albumPosition: media?.albumPosition,
        kind: media?.kind || inferAttachmentKind({ mimeType: blob.type }) || 'file',
        mimeType: blob.type || media?.mimeType || '',
        source: media?.src || '',
        filename: media?.filename || '',
        size: blob.size,
        isVideoPoster: Boolean(media?.isVideoPoster),
        updatedAt: Date.now(),
        blob
      };
      const existingRecords = await this.getPersistentMediaMetadata(database);
      const mediaPlan = planMediaEvictions(existingRecords, record, MEDIA_CACHE_TOTAL_BUDGET_BYTES);
      const evictionKeys = mediaPlan.removeKeys;
      const projectedBytes = mediaPlan.projectedBytes;
      if (projectedBytes > MEDIA_CACHE_TOTAL_BUDGET_BYTES) {
        console.warn('Media cache is full');
        return null;
      }
      await new Promise((resolve, reject) => {
        const transaction = database.transaction([MEDIA_STORE_NAME, MEDIA_METADATA_STORE_NAME], 'readwrite');
        const store = transaction.objectStore(MEDIA_STORE_NAME);
        const metadataStore = transaction.objectStore(MEDIA_METADATA_STORE_NAME);
        evictionKeys.forEach(key => {
          store.delete(key);
          metadataStore.delete(key);
        });
        store.put(record);
        metadataStore.put({ key: record.key, size: record.size, updatedAt: record.updatedAt });
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('Media cache transaction aborted'));
      });
      this.attachPersistentMediaReference(message, record);
      this.scheduleCacheSave();
      return record;
    } catch (error) {
      console.warn('Unable to persist media attachment:', error);
      return null;
    }
  }

  async deletePersistentMedia(database, keys) {
    if (keys.length === 0) return;
    await new Promise((resolve, reject) => {
      const transaction = database.transaction([MEDIA_STORE_NAME, MEDIA_METADATA_STORE_NAME], 'readwrite');
      const store = transaction.objectStore(MEDIA_STORE_NAME);
      const metadataStore = transaction.objectStore(MEDIA_METADATA_STORE_NAME);
      keys.forEach(key => {
        store.delete(key);
        metadataStore.delete(key);
      });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('Media cache cleanup aborted'));
    });
  }

  // Loading history caches media so that a later export can use it, and a
  // crash can leave records behind. Neither may stay on disk indefinitely.
  async purgeExpiredPersistentMedia(maxAgeMs = MEDIA_CACHE_MAX_AGE_MS) {
    try {
      const database = await this.openMediaDatabase();
      if (!database) return;
      const oldestAllowed = Date.now() - maxAgeMs;
      const expired = (await this.getPersistentMediaMetadata(database))
        .filter(record => (record.updatedAt || 0) < oldestAllowed)
        .map(record => record.key);
      await this.deletePersistentMedia(database, expired);
    } catch (error) {
      console.warn('Unable to remove expired media:', error);
    }
  }

  // Resolves to false when the records could not be removed, so that callers
  // never report a cleanup that did not happen.
  async clearPersistentMediaForChat(chatId = this.chatId) {
    if (typeof indexedDB === 'undefined') return true;
    try {
      const database = await this.openMediaDatabase();
      if (!database) return false;
      const keys = await new Promise((resolve, reject) => {
        const request = database.transaction(MEDIA_STORE_NAME, 'readonly')
          .objectStore(MEDIA_STORE_NAME)
          .index('chatId')
          .getAllKeys(chatId || 'no-chat');
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
      await this.deletePersistentMedia(database, keys);
      return true;
    } catch (error) {
      console.warn('Unable to clear persistent media cache:', error);
      return false;
    }
  }

  // Privacy hygiene: exported media is decrypted content persisted in the
  // page-origin IndexedDB, which any script in the page world could read.
  // Wipe the exported chat's records as soon as an export finishes (success or
  // failure) so nothing lingers on disk between sessions. The next export
  // simply re-captures media from the live conversation.
  async wipeExportMediaFootprint(chatIds = [this.chatId]) {
    try {
      this.videoBlobCache.clear();
      this.historyVideoCaptureAttempts.clear();
      const exportedChatIds = new Set(chatIds.filter(Boolean));
      const results = await Promise.all(Array.from(exportedChatIds, chatId => this.clearPersistentMediaForChat(chatId)));
      if (results.includes(false)) {
        this.showNotification(t('warnExportMediaWipeFailed'), 'warning');
        return;
      }
      // Drop dangling references so the plaintext message cache does not keep
      // pointers to records that no longer exist.
      let stripped = false;
      const openChatMessages = exportedChatIds.has(this.chatId) ? this.messageCache.values() : [];
      for (const message of openChatMessages) {
        if (message.albumManifest) {
          message.albumManifest = { expected: message.albumManifest.expected, observed: 0, captured: 0, complete: false, items: [] };
          stripped = true;
        }
        if (Array.isArray(message.mediaRefs) && message.mediaRefs.length > 0) {
          message.mediaRefs = [];
          stripped = true;
        }
      }
      if (stripped) this.scheduleCacheSave();
    } catch (error) {
      console.warn('Post-export media cleanup failed:', error);
      this.showNotification(t('warnExportMediaWipeFailed'), 'warning');
    }
  }

  async loadCachedMessages(chatId) {
    try {
      const cacheKey = this.getCacheKey(chatId);
      const result = await chrome.storage.local.get([cacheKey]);
      
      if (result[cacheKey]) {
        const cachedData = typeof result[cacheKey] === 'string'
          ? JSON.parse(result[cacheKey])
          : result[cacheKey];
        if (Array.isArray(cachedData)) return new Map(cachedData);
        if (Array.isArray(cachedData?.entries)) {
          if (cachedData.truncated) this.showCacheStorageWarning('warnCacheHistoryTruncated');
          return new Map(cachedData.entries);
        }
      }
      return new Map();
    } catch (error) {
      console.error('Error loading cached messages:', error);
      this.showCacheStorageWarning('warnCacheStorageFailed');
      return new Map();
    }
  }

  async saveCachedMessages(chatId = this.chatId, cache = this.messageCache) {
    try {
      const cacheKey = this.getCacheKey(chatId);
      // DOM nodes and WhatsApp blob URLs are session-only. Persisting either
      // makes a later export use stale media references, so only retain the
      // message metadata and recapture attachments from the rendered bubble.
      const dataToStore = Array.from(cache.entries()).map(([key, message]) => [key, {
        ...message,
        element: undefined,
        mediaFingerprint: this.getMessageMediaFingerprint(message),
        media: [],
        // Blob URLs expire with the page, but WhatsApp's quoted-media preview
        // also includes a compact data:image source. Keep one bounded preview
        // so quoted images still export after a page refresh or cache reload.
        quote: message.quote ? {
          ...message.quote,
          media: this.getPersistentQuotedMedia(message.quote.media)
        } : null
      }]);
      
      const createEnvelope = entries => createBoundedMessageEnvelope(
        entries,
        MESSAGE_CACHE_SCHEMA_VERSION,
        MESSAGE_CACHE_MAX_BYTES_PER_CHAT
      );
      let envelope = createEnvelope(dataToStore);
      // Truncation removes entries from the front. Caches written by older
      // versions can be out of order, so sort before dropping anything.
      if (envelope.truncated) {
        envelope = createEnvelope(sortByTime(dataToStore, ([, message]) => this.getRangeTimestamp(message.timestamp)));
      }

      const allStored = await chrome.storage.local.get(null);
      const oldItemBytes = getSerializedByteLength(allStored[cacheKey]);
      let projectedBytes = await chrome.storage.local.getBytesInUse(null);
      projectedBytes = projectedBytes - oldItemBytes + getSerializedByteLength(envelope);
      if (projectedBytes > MESSAGE_CACHE_TOTAL_BUDGET_BYTES) {
        const candidates = Object.entries(allStored)
          .filter(([key]) => key !== cacheKey && key.startsWith(`whatsapp_messages_v${MESSAGE_CACHE_SCHEMA_VERSION}_`))
          .map(([key, value]) => {
            let parsed = value;
            try {
              if (typeof value === 'string') parsed = JSON.parse(value);
            } catch {
              parsed = null;
            }
            return { key, updatedAt: parsed?.updatedAt || 0, bytes: getSerializedByteLength(value) };
          });
        const evictionPlan = chooseOldestEvictions(
          candidates,
          projectedBytes,
          MESSAGE_CACHE_TOTAL_BUDGET_BYTES
        );
        const removeKeys = evictionPlan.removeKeys;
        projectedBytes = evictionPlan.projectedBytes;
        if (removeKeys.length > 0) {
          await chrome.storage.local.remove(removeKeys);
          this.showCacheStorageWarning('warnCacheChatsEvicted');
        }
      }
      if (projectedBytes > MESSAGE_CACHE_TOTAL_BUDGET_BYTES) {
        throw new Error('Message cache storage budget exceeded');
      }

      await chrome.storage.local.set({ [cacheKey]: envelope });

      if (envelope.truncated) this.showCacheStorageWarning('warnCacheHistoryTruncated');
      
      console.log(`Saved ${envelope.entries.length} messages to persistent cache`);
    } catch (error) {
      console.error('Error saving cached messages:', error);
      this.showCacheStorageWarning('warnCacheStorageFailed');
      return false;
    }
    return true;
  }

  async switchToChat(nextChatId, force = false) {
    if (!nextChatId || (!force && (nextChatId === 'no-active-chat' || nextChatId === this.chatId || nextChatId === this.pendingChatId))) return;

    if (this.historySync?.active && nextChatId !== this.historySync.chatId) {
      this.cancelHistorySync('chat-change');
    }

    const loadSequence = ++this.chatLoadSequence;
    const previousChatId = this.chatId;
    const previousCache = this.messageCache;
    this.pendingChatId = nextChatId;
    this.isSwitchingChat = true;
    let switched = false;

    try {
      if (previousChatId && previousChatId !== nextChatId) {
        // Pass a snapshot so an asynchronous write can never persist messages
        // from the chat we are about to enter under the previous chat's key.
        await this.saveCachedMessages(previousChatId, new Map(previousCache));
      }

      const cachedMessages = await this.loadCachedMessages(nextChatId);
      if (loadSequence !== this.chatLoadSequence) return;

      this.chatId = nextChatId;
      this.messageCache = cachedMessages;
      if (previousChatId && previousChatId !== nextChatId) {
        this.videoBlobCache.clear();
        this.historyVideoCaptureAttempts.clear();
        this.whatsappRecordCache.clear();
        this.whatsappAlbumCache.clear();
        this.whatsappDecryptedMediaCache?.clear();
      }
      this.updateCacheIndicator();
      this.setupScrollMonitoring();
      switched = true;
      console.log(`Switched message cache to chat: ${nextChatId}`);
    } finally {
      if (loadSequence === this.chatLoadSequence) {
        this.pendingChatId = null;
        this.isSwitchingChat = false;
        if (switched) this.refreshMessageCache();
      }
    }
  }

  setupChatChangeMonitoring() {
    if (this.chatSwitchObserver || !document.body) return;

    const checkForChatChange = () => {
      clearTimeout(this.chatSwitchTimer);
      this.chatSwitchTimer = setTimeout(() => {
        this.updateChatActions();
        const nextChatId = this.getCurrentChatId();
        if (nextChatId !== this.chatId) {
          this.switchToChat(nextChatId);
        }
      }, 250);
    };

    this.chatSwitchObserver = new MutationObserver(checkForChatChange);
    this.chatSwitchObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  setupScrollMonitoring() {
    const chatContainer = this.getChatContainer();
    if (!chatContainer) return;

    if (chatContainer === this.scrollContainer) return;

    if (this.scrollContainer && this.scrollHandler) {
      this.scrollContainer.removeEventListener('scroll', this.scrollHandler);
    }

    // Monitor scroll events to refresh message cache
    this.scrollContainer = chatContainer;
    this.scrollHandler = this.debounce(() => {
      this.refreshMessageCache();
    }, 500);
    chatContainer.addEventListener('scroll', this.scrollHandler);

    // Initial message scan
    setTimeout(() => {
      this.refreshMessageCache();
    }, 2000);
  }

  debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
      const later = () => {
        clearTimeout(timeout);
        func(...args);
      };
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    };
  }

  waitForWhatsApp() {
    let attempts = 0;
    const maxAttempts = 30; // 30 seconds max wait time
    
    const checkInterval = setInterval(() => {
      attempts++;
      
      // Multiple selectors to check if WhatsApp has loaded
      const chatArea = document.querySelector('[data-testid="conversation-panel"]') || 
                      document.querySelector('#main') ||
                      document.querySelector('div[aria-label="Message list"]') ||
                      document.querySelector('[data-testid="chat-list"]') ||
                      document.querySelector('#pane-side');
      
      console.log(`WhatsApp AI: Checking for WhatsApp load... Attempt ${attempts}`);
      
      if (chatArea) {
        clearInterval(checkInterval);
        console.log('WhatsApp AI: WhatsApp loaded, setting up UI');
        this.setupUI();
        this.observeMessages();
      } else if (attempts >= maxAttempts) {
        clearInterval(checkInterval);
        console.log('WhatsApp AI: Timeout waiting for WhatsApp to load');
        // Still try to setup UI in case selectors changed
        this.setupUI();
      }
    }, 1000);
  }

  // TODO(ai-reply): The "Generate AI Response" menu entry is temporarily
  // disabled. generateResponse(), displayAIResponse() and
  // insertResponseIntoChat() below are kept intact for future development.
  // Re-introduce the button (and its click listener) once auto-reply is
  // hardened against prompt injection and gets an explicit send confirmation.
  // The settings only configure AI replies, so their entries here and in
  // popup.html are hidden too. openSettings() is kept; restore both together,
  // and point the manifest description back to extDescription.
  setupUI() {
    // Check if UI is already setup
    if (document.getElementById('whatsapp-ai-fab')) {
      console.log('WhatsApp AI: UI already exists');
      return;
    }

      console.log('WhatsApp AI: Setting up UI');
      
      // Create floating action button with cache status
      const cacheSize = this.messageCache.size;
      const fabTitle = cacheSize > 0 ? t('fabTitleCached', [String(cacheSize)]) : t('fabTitle');

      const fab = document.createElement('div');
      fab.id = 'whatsapp-ai-fab';
      fab.innerHTML = `
        <div class="ai-fab-button" title="${fabTitle}">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="white">
            <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/>
          </svg>
          ${cacheSize > 0 ? `<div class="cache-indicator">${cacheSize}</div>` : ''}
        </div>
        <div class="ai-menu" id="ai-menu" style="display: none;">
          <div class="history-sync-status" id="history-sync-status" hidden></div>
          <button id="export-conversation">${t('menuExport')}</button>
          <button id="load-full-history">${t('menuLoadHistory')}</button>
          <button id="clear-cache">${t('menuClearCache')}</button>
        </div>
      `;    document.body.appendChild(fab);

    // Add event listeners with error handling
    try {
      const fabButton = document.querySelector('.ai-fab-button');
      const exportBtn = document.getElementById('export-conversation');
      const loadHistoryBtn = document.getElementById('load-full-history');
      const clearCacheBtn = document.getElementById('clear-cache');

      if (fabButton) fabButton.addEventListener('click', this.toggleMenu.bind(this));
      if (exportBtn) exportBtn.addEventListener('click', this.exportConversation.bind(this));
      if (loadHistoryBtn) loadHistoryBtn.addEventListener('click', this.loadFullHistory.bind(this));
      if (clearCacheBtn) clearCacheBtn.addEventListener('click', this.clearMessageCache.bind(this));
      
      console.log('WhatsApp AI: UI setup complete');
      this.updateHistorySyncUI();
    } catch (error) {
      console.error('WhatsApp AI: Error setting up event listeners:', error);
    }
  }

  // The conversation panel exists only while a chat is open. The chat id is not
  // enough: it keeps the last chat after WhatsApp returns to its start screen.
  hasOpenChat() {
    return Boolean(document.querySelector(
      '#main, [data-testid="conversation-panel"], [data-testid="conversation-panel-messages"], .message-in, .message-out'
    ));
  }

  updateChatActions() {
    const available = this.hasOpenChat();
    // An active sync turns its button into "stop", which must stay usable.
    const states = [['export-conversation', available], ['load-full-history', available || Boolean(this.historySync?.active)]];
    for (const [id, enabled] of states) {
      const button = document.getElementById(id);
      if (!button || button.disabled === !enabled) continue;
      button.disabled = !enabled;
      button.title = enabled ? '' : t('menuNeedsOpenChat');
    }
  }

  toggleMenu() {
    this.updateChatActions();
    const menu = document.getElementById('ai-menu');
    menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
  }

  observeMessages() {
    const chatContainer = document.querySelector('[data-testid="conversation-panel"]') || 
                         document.querySelector('#main .copyable-area');
    
    if (!chatContainer) return;

    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (mutation.type === 'childList') {
          mutation.addedNodes.forEach((node) => {
            if (node.nodeType === Node.ELEMENT_NODE && this.isMessageNode(node)) {
              // New message detected - could trigger auto-response here
              console.log('New message detected');
            }
          });
        }
      });
    });

    observer.observe(chatContainer, {
      childList: true,
      subtree: true
    });
  }

  isMessageNode(node) {
    return node.classList && (
      node.classList.contains('message-in') || 
      node.classList.contains('message-out') ||
      node.matches('[data-testid="msg-container"], [data-testid^="conv-msg-"]') ||
      node.querySelector('.message-in, .message-out, [data-testid="msg-container"], [data-testid^="conv-msg-"]')
    );
  }

  async extractMessages(forExport = false) {
    // First, refresh cache with currently visible messages
    this.refreshMessageCache();
    
    // A cache can briefly contain an older fallback-key record alongside the
    // same message's stable WhatsApp id. Collapse only those legacy copies
    // before sorting; two distinct stable ids are always kept.
    const allCachedMessages = this.deduplicateMessages(Array.from(this.messageCache.values()));
    if (forExport) await this.resolveUncertainDates(allCachedMessages);
    
    if (allCachedMessages.length === 0) {
      console.log('No cached messages found, scanning current view...');
      return this.sortMessages(this.deduplicateMessages(this.scanVisibleMessages()));
    }

    const sortedMessages = this.sortMessages(allCachedMessages);

    // For export, return ALL messages. For AI processing, return recent 50
    if (forExport) {
      console.log(`Exporting all ${sortedMessages.length} cached messages`);
      return sortedMessages;
    } else {
      const recentMessages = sortedMessages.slice(-50);
      console.log(`Using ${recentMessages.length} messages from cache for AI (total cached: ${allCachedMessages.length})`);
      return recentMessages;
    }
  }

  detectShortDateOrder(messages) {
    for (const message of messages) {
      const shortDate = String(message?.timestamp || '').match(/(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})/);
      if (!shortDate) continue;
      const first = Number(shortDate[1]);
      const second = Number(shortDate[2]);
      if (first > 12 && second <= 12) {
        this.shortDateOrder = 'dmy';
        break;
      }
      if (second > 12 && first <= 12) {
        this.shortDateOrder = 'mdy';
        break;
      }
    }
  }

  sortMessages(messages) {
    this.detectShortDateOrder(messages);
    return sortByTime([...messages], message => this.getRangeTimestamp(message.timestamp));
  }

  parseTimestamp(timestampStr) {
    try {
      const value = String(timestampStr || '').trim();
      const clock = parseClock(value);
      if (!clock) return Number.MAX_SAFE_INTEGER;
      const { hours, minutes, seconds } = clock;

      let year;
      let month;
      let day;

      // e.g. "10:43, 2026年8月21日" (Chinese WhatsApp UI)
      const chineseDate = value.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
      // e.g. "10:43, 21/08/2026", "10:43 AM, 8/21/2026" or "10:43, 2026-08-21"
      const shortDate = value.match(/(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})/);
      const ymdDate = value.match(/(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})/);

      if (chineseDate) {
        [, year, month, day] = chineseDate.map(Number);
      } else if (ymdDate) {
        [, year, month, day] = ymdDate.map(Number);
      } else if (shortDate) {
        const first = Number(shortDate[1]);
        const second = Number(shortDate[2]);
        year = Number(shortDate[3]);
        let monthFirst = first <= 12 && second > 12;
        if (first > 12 && second <= 12) this.shortDateOrder = 'dmy';
        if (second > 12 && first <= 12) this.shortDateOrder = 'mdy';
        if (first <= 12 && second <= 12 && this.shortDateOrder) {
          monthFirst = this.shortDateOrder === 'mdy';
        } else if (first <= 12 && second <= 12) {
          try {
            const order = new Intl.DateTimeFormat(undefined, {
              year: 'numeric', month: 'numeric', day: 'numeric'
            }).formatToParts(new Date(2001, 10, 22)).filter(part =>
              ['year', 'month', 'day'].includes(part.type)
            ).map(part => part.type);
            monthFirst = order.indexOf('month') < order.indexOf('day');
          } catch (error) {
            monthFirst = false;
          }
        }
        if (monthFirst) {
          month = first;
          day = second;
        } else {
          day = first;
          month = second;
        }
      } else {
        const today = new Date();
        year = today.getFullYear();
        month = today.getMonth() + 1;
        day = today.getDate();
      }

      const parsedDate = new Date(year, month - 1, day, hours, minutes, seconds);
      const result = parsedDate.getTime();
      const validDate = parsedDate.getFullYear() === year && parsedDate.getMonth() === month - 1 &&
                        parsedDate.getDate() === day && parsedDate.getHours() === hours &&
                        parsedDate.getMinutes() === minutes;
      return Number.isNaN(result) || !validDate ? Number.MAX_SAFE_INTEGER : result;
    } catch (error) {
      return Number.MAX_SAFE_INTEGER;
    }
  }

  parseDateInput(value, { endExclusive = false } = {}) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(year, month - 1, day + (endExclusive ? 1 : 0));
    const expected = new Date(year, month - 1, day);
    if (expected.getFullYear() !== year || expected.getMonth() !== month - 1 || expected.getDate() !== day) {
      return null;
    }
    return date.getTime();
  }

  createExportDateRange(startDate, endDate) {
    if (!startDate && !endDate) return null;
    const startMs = this.parseDateInput(startDate);
    const endExclusiveMs = this.parseDateInput(endDate, { endExclusive: true });
    if (startMs === null || endExclusiveMs === null || startMs >= endExclusiveMs) return null;
    return { startDate, endDate, startMs, endExclusiveMs };
  }

  getRangeTimestamp(timestamp) {
    if (!this.getDatePart(timestamp)) return null;
    const parsed = this.parseTimestamp(timestamp);
    return parsed === Number.MAX_SAFE_INTEGER ? null : parsed;
  }

  isMessageInDateRange(message, range) {
    if (!range) return true;
    const timestamp = this.getRangeTimestamp(message?.timestamp);
    return timestamp !== null && timestamp >= range.startMs && timestamp < range.endExclusiveMs;
  }

  filterMessagesByDateRange(messages, range) {
    return range ? messages.filter(message => this.isMessageInDateRange(message, range)) : messages;
  }

  hasReachedRangeStart(snapshot, range) {
    if (!range?.startMs) return false;
    const oldestTimestamp = this.getRangeTimestamp(snapshot?.oldestTimestamp);
    return oldestTimestamp !== null && oldestTimestamp < range.startMs;
  }

  scanVisibleMessages() {
    const scanned = [];
    let incomingRunSender = '';
    let lastIncomingSender = '';
    let lastOutgoingSender = '';

    // The pre-plain-text node exists for ordinary text messages, but WhatsApp
    // can omit it from photo/video-only bubbles. Scan message *bubbles* first
    // so every attachment has a chance to be exported.
    const messageRoots = new Set();
    document.querySelectorAll('.message-in, .message-out, [data-testid="msg-container"]').forEach(node => {
      // data-testid="msg-container" can be nested inside message-in/out.
      // Prefer the enclosing bubble so one WhatsApp message yields one scan.
      const root = node.closest('[data-id], [data-message-id]') ||
                   node.closest('.message-in, .message-out') ||
                   node;
      messageRoots.add(root);
    });

    Array.from(messageRoots).forEach((element, index) => {
      try {
        const preTextElement = element.matches('[data-pre-plain-text]')
          ? element
          : element.querySelector('[data-pre-plain-text]');
        const preText = preTextElement?.getAttribute('data-pre-plain-text') || '';
        const preTextMatch = preText.match(/\[([^\]]+)\]\s*(.+?):\s*$/);
        const isOutgoing = this.isOutgoingMessageElement(element);
        // Every scanned bubble helps date its neighbours, even if it is skipped below.
        const entry = { timestamp: preTextMatch?.[1] || this.extractTimestamp(element), message: null };
        scanned.push(entry);
        let sender = preTextMatch?.[2] || this.extractSender(element, !isOutgoing);

        if (isOutgoing) {
          incomingRunSender = '';
          if (preTextMatch) lastOutgoingSender = sender;
          else sender = lastOutgoingSender || sender;
        } else {
          if (sender === 'Contact') {
            const phone = (element.textContent || '').match(/\+\d[\d\s()\-]{6,}\d/);
            // Groups label the first bubble of each run, so an unlabelled bubble
            // belongs to the incoming bubble directly above it. After one of the
            // user's own messages, only a one-to-one chat has a single candidate.
            sender = phone?.[0]?.replace(/\s+/g, ' ').trim() || incomingRunSender ||
              (this.isDirectChatMessage(element) ? lastIncomingSender : '') || sender;
          }
          if (sender !== 'Contact') {
            incomingRunSender = sender;
            lastIncomingSender = sender;
          }
        }

        // Extract text and media independently. A video or image message may
        // have no caption, but it still needs an entry in the export.
        const quote = this.extractQuotedMessage(element);
        const messageText = this.extractMessageText(element, { excludeQuoted: true }) ||
                            this.extractMessageTextFromElement(element, { excludeQuoted: true });
        const media = this.extractMediaFromElement(element, { excludeQuoted: true });
        const mediaHint = this.getMediaHint(element);
        if (!messageText?.trim() && media.length === 0 && !mediaHint) return;

        // Create message object
        entry.message = {
          id: index,
          text: messageText?.trim() || '',
          timestamp: entry.timestamp,
          sender: sender,
          type: isOutgoing ? 'outgoing' : 'incoming',
          chatId: this.chatId,
          media,
          mediaHint,
          quote,
          preText: preText,
          messageId: this.getStableMessageId(element),
          element: element
        };
      } catch (error) {
        console.error('Error processing message element:', error);
      }
    });

    this.detectShortDateOrder(scanned);
    inferMissingDates(scanned, {
      getDatePart: timestamp => this.getDatePart(timestamp),
      parse: timestamp => this.getRangeTimestamp(timestamp)
    });
    return scanned.filter(entry => entry.message).map(({ message, timestamp, dateConfidence }) =>
      Object.assign(message, { timestamp, dateConfidence }));
  }

  isDirectChatMessage(element) {
    const identifiers = this.getStableMessageId(element) + ' ' + String(this.chatId || '');
    return !/@(?:g\.us|broadcast|newsletter)/.test(identifiers) && /@(?:c\.us|lid|s\.whatsapp\.net)/.test(identifiers);
  }

  getDateConfidence(message) {
    if (!this.getDatePart(message?.timestamp)) return DATE_CONFIDENCE.none;
    if (Number.isInteger(message.dateConfidence)) return message.dateConfidence;
    return message.preText ? DATE_CONFIDENCE.exact : DATE_CONFIDENCE.likely;
  }

  // WhatsApp's own record has the exact time of a message whose bubble did not
  // settle its date. These lookups are optional and must not stall an export.
  async resolveUncertainDates(messages, timeoutMs = 15000) {
    const uncertain = messages.filter(message => this.getDateConfidence(message) <= DATE_CONFIDENCE.guess);
    const deadline = Date.now() + timeoutMs;
    for (const message of uncertain) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const record = await this.settleWithin(this.getWhatsAppMessageRecord(message).catch(() => null), remaining, null);
      const seconds = Number(record?.t);
      if (!seconds) continue;
      const date = new Date(seconds * 1000);
      const clock = getLastClock(message.timestamp) ||
        String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
      message.timestamp = replaceTimestampDate(clock, date);
      message.dateConfidence = DATE_CONFIDENCE.exact;
    }
    return messages;
  }

  getStableMessageId(element) {
    for (const node of [element, element.closest('[data-id], [data-message-id], [data-msg-id]')]) {
      if (!node) continue;
      for (const attribute of ['data-id', 'data-message-id', 'data-msg-id']) {
        const value = node.getAttribute(attribute);
        if (value) return value;
      }
    }
    return '';
  }

  isEmojiNode(node) {
    return node.matches('img.emoji, img[data-plain-text], [data-emoji], [data-testid*="emoji" i]');
  }

  // WhatsApp renders emoji as images, so textContent alone would drop them.
  getNodeText(node) {
    let text = '';
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        text += child.nodeValue;
      } else if (child.nodeType === 1) {
        const tag = child.tagName.toLowerCase();
        if (tag === 'br') text += '\n';
        else if (tag === 'img') text += child.getAttribute('data-plain-text') || (this.isEmojiNode(child) ? child.getAttribute('alt') : '') || '';
        // The invisible spacer that reserves room for the clock is not content.
        else if (!child.matches('[data-testid="msg-meta"], [data-testid="msg-time"]') &&
                 !(child.getAttribute('aria-hidden') === 'true' && isClockLabel(child.textContent))) text += this.getNodeText(child);
      }
    }
    return text;
  }

  // Body text is never filtered by its wording: "Meet at 10:30", "I AM here"
  // and "video" are all valid messages. Only labels outside the body are.
  isBubbleChrome(text, element) {
    if (element.closest('[data-testid="msg-meta"], [data-testid="msg-time"]') || this.isSystemMessage(text, element)) return true;
    if (element.closest('.selectable-text, [data-testid="conversation-text"], [data-testid="msg-text"]')) return false;
    return isClockLabel(text) || this.isUiChromeText(text);
  }

  getMediaHint(element) {
    const quoted = this.findQuotedMessageContainer(element);
    const inQuote = node => Boolean(quoted && (node === quoted || quoted.contains(node)));
    const has = selector => Array.from(element.querySelectorAll(selector)).some(node => !inQuote(node) && !this.isEmojiNode(node));
    if (has('[data-testid="video-content"], [data-testid="media-play"], [data-testid="msg-video"], video')) {
      return 'video';
    }
    if (has('audio, [data-testid*="audio" i], [data-testid*="voice" i], [data-icon="audio-download"]')) return 'audio';
    // A document bubble is rendered around a thumbnail. Treat the file before
    // its preview image so the MP4/JPEG never hides a PDF or DOCX.
    if (this.getDownloadableAttachmentCards(element).some(card => !inQuote(card.node) && card.kind === 'file')) return 'file';
    if (has('img, [style*="background-image"]')) return 'image';
    if (has('[data-testid*="document" i], [data-testid*="file" i], a[download]')) return 'file';
    return '';
  }

  getDatePart(timestamp) {
    const value = String(timestamp || '');
    const chineseDate = value.match(/(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)/);
    if (chineseDate) return chineseDate[1];

    const ymdDate = value.match(/(\d{4}[/.\-]\d{1,2}[/.\-]\d{1,2})/);
    if (ymdDate) return ymdDate[1];

    const dmyDate = value.match(/(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{4})/);
    return dmyDate ? dmyDate[1] : '';
  }

  findQuotedMessageContainer(element) {
    const selectors = [
      '[data-testid="quoted-message"]',
      '[data-testid="quoted-message-container"]',
      '[data-testid*="quoted" i]',
      '[data-testid*="reply" i]'
    ];

    for (const selector of selectors) {
      const candidate = element.querySelector(selector);
      if (candidate && candidate !== element) return candidate;
    }
    return null;
  }

  extractQuotedMessage(element) {
    const container = this.findQuotedMessageContainer(element);
    if (!container) return null;

    const senderElement = container.querySelector('[data-testid="author"], [data-testid*="sender" i], [data-testid*="author" i]');
    const sender = senderElement?.textContent?.trim() || '';
    const media = this.extractMediaFromElement(container);
    const mediaHint = this.getMediaHint(container);
    const text = this.extractMessageText(container) || this.extractMessageTextFromElement(container);

    return { sender, text, media, mediaHint };
  }

  getAttachmentKey(node) {
    const attachmentSelectors = '[data-attachment-id], [data-media-id], [data-testid="image-thumb"], [data-testid="video-content"], [data-testid="msg-video"], [data-testid="document-thumb"], [data-testid="document-message"], [data-testid="document-content"], [data-testid="audio-message"]';
    const container = node.closest(attachmentSelectors) || node;
    for (const attribute of ['data-attachment-id', 'data-media-id', 'data-id']) {
      const value = container.getAttribute(attribute);
      if (value) return 'id:' + value;
    }
    if (!this.mediaAttachmentKeys.has(container)) {
      this.mediaAttachmentKeys.set(container, 'dom:' + this.mediaAttachmentSequence++);
    }
    return this.mediaAttachmentKeys.get(container);
  }

  extractAttachmentFilename(labels = []) {
    const extensions = 'pdf|docx?|xlsx?|pptx?|csv|txt|rtf|odt|ods|odp|zip|rar|7z|tar|gz|json|epub|mp3|m4a|ogg|opus|wav|amr|mp4|mov|webm|mkv|avi';
    // WhatsApp sometimes renders "file.pdf3 pages · PDF" with no separator.
    // Reject a longer word (".pdfx") but accept digits/metadata glued to the end.
    const pattern = new RegExp('([^<>:"/\\\\|?*\\n\\r]{1,200}?\\.(?:' + extensions + '))(?![a-zA-Z])', 'i');
    for (const label of labels) {
      const value = String(label || '')
        .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
        .trim();
      if (!value) continue;
      for (const line of value.split(/\r?\n/).map(part => part.trim()).filter(Boolean)) {
        const match = line.match(pattern);
        if (!match) continue;
        let filename = match[1].trim();
        // WhatsApp prints "3 pages · 2 MB · PDF" in the same line on some
        // builds. Keep only the text after the last metadata separator.
        filename = filename.replace(/^.*[·•|]\s*/, '');
        filename = filename.replace(/^(?:PDF|DOC|DOCX|XLS|XLSX|PPT|PPTX|TXT|CSV|ZIP|FILE)\s+(?=.*\.)/i, '');
        filename = filename.replace(/^(?:download|télécharger|telecharger|open|ouvrir|save|enregistrer)\s+(?=.*\.)/i, '');
        if (filename && !/^\.+$/.test(filename)) return filename.slice(0, 200);
      }
    }
    return '';
  }

  getMimeTypeFromFilename(filename = '') {
    const extension = String(filename).match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase() || '';
    const types = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      csv: 'text/csv', txt: 'text/plain', rtf: 'application/rtf',
      odt: 'application/vnd.oasis.opendocument.text',
      ods: 'application/vnd.oasis.opendocument.spreadsheet',
      odp: 'application/vnd.oasis.opendocument.presentation',
      zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
      gz: 'application/gzip', tar: 'application/x-tar', json: 'application/json', epub: 'application/epub+zip',
      mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/opus', wav: 'audio/wav', amr: 'audio/amr',
      mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo'
    };
    return types[extension] || '';
  }

  getAttachmentCardLabels(node) {
    const labels = [];
    for (const attribute of ['data-filename', 'data-mime-type', 'title', 'aria-label', 'download']) {
      const value = node.getAttribute?.(attribute);
      if (value) labels.push(value);
    }
    for (const child of node.querySelectorAll?.('[data-filename], [title], [aria-label]') || []) {
      for (const attribute of ['data-filename', 'title', 'aria-label']) {
        const value = child.getAttribute(attribute);
        if (value) labels.push(value);
      }
    }
    // textContent is used instead of innerText: scanning runs on every visible
    // bubble during history sync, and innerText would force a layout each time.
    labels.push(node.textContent || '');
    return labels;
  }

  getDocumentCardRoot(signal, element) {
    let current = signal;
    let fallback = null;
    for (let depth = 0; current && current !== element && depth < 7; depth++, current = current.parentElement) {
      if (current.matches('a, [role="button"], [tabindex], [data-testid*="document" i], [data-testid*="file" i], [data-testid*="audio" i]')) {
        fallback = current;
      }
      const filename = this.extractAttachmentFilename(this.getAttachmentCardLabels(current));
      if (!filename) continue;
      const hasFileChrome = current.matches('a, [role="button"], [tabindex], [data-testid*="document" i], [data-testid*="file" i], [data-testid*="audio" i]') ||
        current.querySelector('[data-icon*="document" i], [data-icon*="pdf" i], [data-icon*="file" i], [data-icon*="audio" i], [data-testid*="document" i], [data-testid*="audio" i], a[download]');
      if (hasFileChrome) return current;
    }
    return fallback || signal.parentElement || signal;
  }

  extractMediaFromElement(element, { excludeQuoted = false } = {}) {
    const media = [];
    const seenSources = new Set();
    const quotedContainer = excludeQuoted ? this.findQuotedMessageContainer(element) : null;
    const attachmentCards = this.getDownloadableAttachmentCards(element);
    const getAttachmentKey = node => this.getAttachmentKey(node);

    const addMediaSource = (src, node, kind, details = {}) => {
      if (quotedContainer?.contains(node)) return;
      if (!src || seenSources.has(src)) return;

      seenSources.add(src);
      const attachmentKey = details.attachmentKey || getAttachmentKey(node);
      media.push({
        kind,
        src,
        ...details,
        attachmentKey,
        stableAttachmentId: details.stableAttachmentId || (attachmentKey.startsWith('id:') ? attachmentKey.slice(3) : ''),
        filename: details.filename || node.getAttribute('data-filename') ||
                  node.closest('[data-filename]')?.getAttribute('data-filename') ||
                  node.getAttribute('alt') ||
                  ''
      });
    };

    const addMedia = (node, kind, details = {}) => {
      const src = node.currentSrc || node.src || node.href ||
                  node.getAttribute('src') || node.getAttribute('data-src') || node.getAttribute('data-url');
      addMediaSource(src, node, kind, details);
    };

    const insideAttachmentCard = node => attachmentCards.some(card => card.node.contains(node));
    element.querySelectorAll('img').forEach(image => {
      const context = [
        image.getAttribute('data-testid'),
        image.getAttribute('alt'),
        image.className,
        image.closest('[data-testid]')?.getAttribute('data-testid')
      ].filter(Boolean).join(' ');
      if (!insideAttachmentCard(image) &&
          !/avatar|profile[-_ ]?picture|contact[-_ ]?photo|(?:^|\s)emoji(?:\s|$)/i.test(context) &&
          !image.closest('[data-testid*="document" i], [data-testid*="emoji" i], [data-emoji], [data-plain-text]')) {
        addMedia(image, 'image', {
          isVideoPoster: Boolean(image.closest('[data-testid="video-content"], [data-testid="msg-video"]'))
        });
      }
    });

    element.querySelectorAll('[style*="background-image"]').forEach(backgroundNode => {
      if (insideAttachmentCard(backgroundNode) || this.isEmojiNode(backgroundNode)) return;
      const backgroundImage = backgroundNode.style.backgroundImage || getComputedStyle(backgroundNode).backgroundImage;
      for (const match of backgroundImage.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/g)) {
        const source = match[2]?.trim();
        if (/^(?:blob:|data:image\/|https?:\/\/)/i.test(source) && !/^data:image\/svg\+xml/i.test(source)) {
          addMediaSource(source, backgroundNode, 'image', {
            isVideoPoster: Boolean(backgroundNode.closest('[data-testid="video-content"], [data-testid="msg-video"]'))
          });
        }
      }
    });

    element.querySelectorAll('video, video source').forEach(video => addMedia(video, 'video'));
    for (const container of this.getVideoContainers(element)) {
      if (quotedContainer?.contains(container)) continue;
      const attachmentKey = getAttachmentKey(container);
      if (!media.some(item => item.kind === 'video' && item.attachmentKey === attachmentKey)) {
        addMediaSource('attachment:video:' + attachmentKey, container, 'video', { attachmentKey, requiresDownload: true });
      }
    }
    element.querySelectorAll('audio, audio source').forEach(audio => addMedia(audio, 'audio'));

    element.querySelectorAll('a[href], [role="link"][href]').forEach(link => {
      if (insideAttachmentCard(link)) return;
      const src = link.href || link.getAttribute('href') || '';
      const wrapper = link.closest('[data-testid*="document" i], [data-testid*="file" i], [data-filename], [download]') || link;
      const text = String(link.textContent || '').replace(/\s+/g, ' ').trim();
      const filename = link.getAttribute('download') || link.getAttribute('data-filename') ||
        wrapper.getAttribute('data-filename') || link.getAttribute('title') ||
        this.extractAttachmentFilename([text, wrapper.textContent, link.getAttribute('aria-label')]);
      const context = [wrapper.getAttribute('data-testid'), link.getAttribute('aria-label'), link.getAttribute('title'), text].filter(Boolean).join(' ');
      const mimeType = link.getAttribute('type') || wrapper.getAttribute('data-mime-type') ||
        this.getMimeTypeFromFilename(filename);
      const downloadable = link.hasAttribute('download') || Boolean(link.download);
      const kind = inferAttachmentKind({ mimeType, filename, src, context, downloadable });
      if (kind && kind !== 'image') addMediaSource(src, link, kind, { filename, mimeType });
    });

    for (const card of attachmentCards) {
      if (quotedContainer?.contains(card.node)) continue;
      const attachmentKey = card.attachmentKey || getAttachmentKey(card.node);
      if (media.some(item => item.attachmentKey === attachmentKey)) continue;
      addMediaSource('attachment:' + attachmentKey, card.node, card.kind, {
        attachmentKey, filename: card.filename, mimeType: card.mimeType,
        documentIndex: card.documentIndex, requiresDownload: true
      });
    }

    return media;
  }

  getDownloadableAttachmentCards(element) {
    if (!(element instanceof Element)) return [];
    const chromeSelector = '[data-testid*="document" i], [data-testid*="file" i], [role="button"], [tabindex], a[download]';
    const iconSelector = '[data-icon*="document" i], [data-icon*="pdf" i], [data-icon*="file" i], [data-icon="audio-download"], [data-icon*="audio" i]';
    const signalNodes = new Set();
    for (const node of element.querySelectorAll(iconSelector)) signalNodes.add(node);
    for (const node of element.querySelectorAll('[data-filename], [data-mime-type], a[download]')) signalNodes.add(node);
    for (const node of element.querySelectorAll('[title], [aria-label]')) {
      if (this.extractAttachmentFilename([node.getAttribute('title'), node.getAttribute('aria-label')])) signalNodes.add(node);
    }
    const roots = [];
    for (const signal of signalNodes) {
      if (signal === element) continue;
      let root = this.getDocumentCardRoot(signal, element);
      // Prefer the closest real card chrome while still containing the signal.
      const chrome = root?.matches(chromeSelector) ? root : root?.querySelector?.(chromeSelector);
      if (chrome && chrome !== element && chrome.contains(signal)) root = chrome.closest(chromeSelector) || chrome;
      if (!root || root === element || !element.contains(root)) continue;
      if (!roots.includes(root)) roots.push(root);
    }
    const cards = [];
    for (let root of roots) {
      // When both a wrapper and its inner card were detected, keep the inner
      // card only if it describes the same filename.
      const filename = this.extractAttachmentFilename(this.getAttachmentCardLabels(root));
      if (!filename && !root.matches('[data-filename], [data-mime-type], a[download], [data-testid*="audio" i]') &&
          !root.querySelector('[data-filename], [data-mime-type], a[download], [data-icon*="audio" i]')) continue;
      // A title such as "Download clip.mp4" belongs to the video player, not
      // to a document card. Only keep it when real document chrome is present.
      if (/\.(?:mp4|mov|webm|mkv|avi|jpe?g|png|gif|webp|heic|heif|bmp|tiff?)$/i.test(filename) &&
          !root.querySelector('[data-icon*="document" i], [data-testid*="document" i]')) continue;
      // Include the page preview when it sits next to the filename card so its
      // thumbnail is recognized as part of the document rather than an image.
      const previewParent = root.parentElement;
      if (previewParent && previewParent !== element &&
          !previewParent.matches('[data-id], [data-message-id], [data-msg-id]') &&
          !root.querySelector('img, [style*="background-image"]') &&
          previewParent.querySelector('img, [style*="background-image"]')) {
        const parentFilename = this.extractAttachmentFilename(this.getAttachmentCardLabels(previewParent));
        if (!parentFilename || parentFilename.normalize('NFC') === filename.normalize('NFC')) root = previewParent;
      }
      const sameFilename = value => Boolean(filename) && value.normalize('NFC') === filename.normalize('NFC');
      // Prefer the innermost card for one filename. A broad signal ancestor
      // must not turn several document cards into one attachment.
      const nestedIndex = cards.findIndex(card => card.node !== root && card.node.contains(root) && sameFilename(card.filename));
      if (nestedIndex >= 0) cards.splice(nestedIndex, 1);
      else if (cards.some(card => card.node !== root && root.contains(card.node) && sameFilename(card.filename))) continue;
      if (cards.some(card => card.node === root)) continue;
      const mimeType = root.getAttribute('data-mime-type') ||
        root.querySelector('[data-mime-type]')?.getAttribute('data-mime-type') ||
        this.getMimeTypeFromFilename(filename);
      const audio = /audio/i.test(root.getAttribute('data-testid') || '') ||
        /^audio\//i.test(mimeType) || Boolean(root.querySelector('[data-icon="audio-download"], [data-testid="audio-message"]'));
      cards.push({
        node: root,
        kind: audio ? 'audio' : 'file',
        filename,
        mimeType,
        attachmentKey: this.getAttachmentKey(root)
      });
    }
    let documentIndex = 0;
    for (const card of cards) {
      card.documentIndex = card.kind === 'file' ? documentIndex++ : 0;
    }
    return cards;
  }

  getPersistentQuotedMedia(mediaItems = []) {
    const candidates = mediaItems.filter(media =>
      media?.kind === 'image' &&
      /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(media.src || '') &&
      media.src.length <= 256 * 1024
    );
    if (candidates.length === 0) return [];

    // The longest Base64 candidate is normally WhatsApp's highest-quality
    // embedded preview. Persist only one to keep local cache size bounded.
    return [{ ...candidates.sort((a, b) => b.src.length - a.src.length)[0] }];
  }

  getMessageMediaFingerprint(message) {
    const identities = (message?.media || []).map((media, index) => {
      const kind = media.kind || 'unknown';
      const stableId = media.stableAttachmentId || (String(media.attachmentKey || '').startsWith('id:')
        ? media.attachmentKey.slice(3)
        : '');
      const filename = String(media.filename || '').trim().toLowerCase();
      const identity = stableId
        ? 'id:' + stableId
        : kind === 'image'
          ? media.src || filename
          : filename
            ? 'name:' + filename + ':' + index
            : media.src || '';
      return identity ? kind + ':' + identity : '';
    }).filter(Boolean).sort();
    if (identities.length) return this.hashMediaIdentity(identities.join('|'));
    if (message?.mediaFingerprint) return String(message.mediaFingerprint);

    const referenceIdentities = (message?.mediaRefs || []).map((reference, index) => {
      const kind = reference.kind || 'unknown';
      const stableId = reference.stableAttachmentId || (String(reference.attachmentKey || '').startsWith('id:')
        ? reference.attachmentKey.slice(3)
        : '');
      const filename = String(reference.filename || '').trim().toLowerCase();
      const identity = stableId ? 'id:' + stableId : filename ? 'name:' + filename + ':' + index : '';
      return identity ? kind + ':' + identity : '';
    }).filter(Boolean).sort();
    return referenceIdentities.length ? this.hashMediaIdentity(referenceIdentities.join('|')) : '';
  }

  createMessageId(message) {
    if (message.messageId) return 'id:' + message.messageId;
    const domId = message.element instanceof Element ? this.getStableMessageId(message.element) : '';
    if (domId) return 'id:' + domId;

    const textPreview = String(message.text || '').substring(0, 50).replace(/\s+/g, ' ');
    const mediaFingerprint = this.getMessageMediaFingerprint(message);
    return String(message.timestamp || '') + '|' + String(message.sender || '') + '|' + textPreview +
      '|media:' + (mediaFingerprint || 'none');
  }

  getMessageContentKey(message) {
    const timestamp = String(message.timestamp || '').trim();
    const sender = String(message.sender || '').trim();
    const text = String(message.text || '').replace(/\s+/g, ' ').trim();
    const media = this.getMessageMediaFingerprint(message);
    return { timestamp, sender, text, media };
  }


  areSameMessage(first, second) {
    if (first.messageId && second.messageId) return first.messageId === second.messageId;

    const firstKey = this.getMessageContentKey(first);
    const secondKey = this.getMessageContentKey(second);
    if (firstKey.timestamp !== secondKey.timestamp || firstKey.sender !== secondKey.sender) return false;

    // This bridges a legacy cache entry (without a stable id) to the live
    // WhatsApp record. Do not merge two records that both have stable ids.
    if (firstKey.text && secondKey.text) return firstKey.text === secondKey.text;
    return Boolean(firstKey.media && secondKey.media && firstKey.media === secondKey.media);
  }

  // The rendered text is current, so an edit replaces the cached text. A long
  // message collapsed behind "Read more" must not shorten a complete copy.
  chooseLiveText(cachedText, liveText) {
    const cached = String(cachedText || '');
    const live = String(liveText || '');
    if (!live) return cached;
    const visiblePart = live.replace(/\s*(?:…|\.{3})\s*$/, '');
    return visiblePart.length > 500 && cached.length > live.length && cached.startsWith(visiblePart) ? cached : live;
  }

  mergeMessageRecords(target, source) {
    const live = source.element instanceof Element;
    target.text = live ? this.chooseLiveText(target.text, source.text) : target.text || source.text || '';
    if (live && source.type) target.type = source.type;
    const sourceConfidence = this.getDateConfidence(source);
    if (source.timestamp && sourceConfidence >= this.getDateConfidence(target)) {
      target.timestamp = source.timestamp;
      target.dateConfidence = sourceConfidence;
    }
    // A real name beats "You", which beats the generic "Contact".
    const senderRank = sender => !sender ? 0 : sender === 'Contact' ? 1 : sender === 'You' ? 2 : 3;
    if (senderRank(source.sender) > senderRank(target.sender) || (live && source.preText && senderRank(source.sender) === 3)) {
      target.sender = source.sender;
    }
    target.preText = target.preText || source.preText || '';
    target.messageId = target.messageId || source.messageId || '';
    target.mediaHint = target.mediaHint || source.mediaHint || '';
    target.albumManifest = source.albumManifest || target.albumManifest;
    target.mediaFingerprint = target.mediaFingerprint || source.mediaFingerprint || this.getMessageMediaFingerprint(source);
    target.chatId = target.chatId || source.chatId || this.chatId || '';
    target.persistentMessageKey = target.persistentMessageKey || source.persistentMessageKey || '';
    target.quote = source.quote || target.quote || null;
    target.element = source.element instanceof Element ? source.element : target.element;

    const seenSources = new Set();
    target.media = [...(target.media || []), ...(source.media || [])].filter(media => {
      if (!media?.src || seenSources.has(media.src)) return false;
      seenSources.add(media.src);
      return true;
    });
    const seenReferences = new Set();
    target.mediaRefs = [...(target.mediaRefs || []), ...(source.mediaRefs || [])].filter(reference => {
      if (!reference?.key || seenReferences.has(reference.key)) return false;
      seenReferences.add(reference.key);
      return true;
    });
    return target;
  }

  deduplicateMessages(messages) {
    const uniqueMessages = [];

    for (const message of messages) {
      const duplicate = uniqueMessages.find(candidate => this.areSameMessage(candidate, message));
      if (duplicate) {
        this.mergeMessageRecords(duplicate, message);
      } else {
        uniqueMessages.push({
          ...message,
          media: [...(message.media || [])],
          mediaRefs: [...(message.mediaRefs || [])]
        });
      }
    }

    return uniqueMessages;
  }

  extractMessageTextFromElement(element, { excludeQuoted = false } = {}) {
    // Extract text from the message element, handling multiple spans
    const textSelectors = [
      '.selectable-text span',
      '.selectable-text',
      '._ao3e span',
      '._ao3e'
    ];

    let fullText = '';
    
    for (const selector of textSelectors) {
      const textElements = element.querySelectorAll(selector);
      if (textElements.length > 0) {
        const outermost = Array.from(textElements).filter((el, _, all) => !all.some(other => other !== el && other.contains(el)));
        outermost.forEach(el => {
          if (excludeQuoted && this.findQuotedMessageContainer(element)?.contains(el)) return;
          const text = this.getNodeText(el).trim();
          if (text && !this.isBubbleChrome(text, el)) {
            fullText += text + ' ';
          }
        });
        break; // Use the first selector that finds elements
      }
    }

    return fullText.trim();
  }

  isUiChromeText(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!value) return true;
    return /^(tail-(?:in|out)|video-pip|media-play|msg-video|ic-[\w-]+|wds-ic-[\w-]+|已转发|forwarded|照片|photo|图片|image|video)$/.test(value);
  }

  isOutgoingMessageElement(element) {
    // The scanned root can be the bubble itself, a node inside it, or the
    // [data-id] row around it, so look in both directions.
    const bubble = element.closest('.message-in, .message-out') || element.querySelector('.message-in, .message-out');
    if (bubble) return bubble.classList.contains('message-out');
    return /^true_/.test(this.getStableMessageId(element));
  }

  isSystemMessage(_text, element) {
    if (!(element instanceof Element)) return false;
    return Boolean(element.closest([
      '[data-testid="system-message"]',
      '[data-testid="notification-message"]',
      '[data-testid="group-notification"]',
      '[role="separator"]'
    ].join(', ')));
  }

  updateCacheIndicator() {
    const fab = document.querySelector('.ai-fab-button');
    if (!fab) return;
    
    const existingIndicator = fab.querySelector('.cache-indicator');
    const cacheSize = this.messageCache.size;
    
    if (cacheSize > 0) {
      if (existingIndicator) {
        existingIndicator.textContent = cacheSize;
      } else {
        const indicator = document.createElement('div');
        indicator.className = 'cache-indicator';
        indicator.textContent = cacheSize;
        fab.appendChild(indicator);
      }
      fab.title = t('fabTitleCachedMessages', [String(cacheSize)]);
    } else {
      if (existingIndicator) {
        existingIndicator.remove();
      }
      fab.title = t('fabTitle');
    }
  }

  refreshMessageCache() {
    if (this.isSwitchingChat || this.chatId === 'no-active-chat') {
      return { added: 0, total: this.messageCache.size };
    }

    const visibleMessages = this.scanVisibleMessages();
    let newMessagesCount = 0;
    let cacheChanged = false;
    const visibleKeys = [];
    const unplacedKeys = new Set();

    visibleMessages.forEach(message => {
      const messageId = this.createMessageId(message);
      let existingKey = this.messageCache.has(messageId) ? messageId : null;
      let cachedMessage = existingKey ? this.messageCache.get(existingKey) : null;

      // When a live record now exposes a stable data-id, merge any matching
      // legacy cache record rather than retaining a second exported message.
      if (!cachedMessage) {
        const legacyEntry = Array.from(this.messageCache.entries()).find(([, candidate]) =>
          this.areSameMessage(candidate, message)
        );
        if (legacyEntry) {
          [existingKey, cachedMessage] = legacyEntry;
        }
      }

      if (!cachedMessage) {
        this.messageCache.set(messageId, message);
        visibleKeys.push(messageId);
        unplacedKeys.add(messageId);
        newMessagesCount++;
        cacheChanged = true;
      } else {
        this.mergeMessageRecords(cachedMessage, message);

        // Replace the old fallback cache key with WhatsApp's stable id as soon
        // as it becomes available. This prevents future re-render duplicates.
        if (existingKey !== messageId && message.messageId) {
          this.messageCache.delete(existingKey);
          this.messageCache.set(messageId, cachedMessage);
          unplacedKeys.add(messageId);
          existingKey = messageId;
        }
        visibleKeys.push(existingKey);
        cacheChanged = true;
      }
    });
    if (unplacedKeys.size > 0) this.placeCachedMessages(visibleKeys, unplacedKeys);

    if (cacheChanged) {
      console.log(`Added ${newMessagesCount} new messages to cache. Total: ${this.messageCache.size}`);
      this.scheduleCacheSave();
    }
    if (newMessagesCount > 0) {
      this.updateCacheIndicator(); // Update the UI indicator
    }
    return { added: newMessagesCount, total: this.messageCache.size };
  }

  placeCachedMessages(visibleKeys, unplacedKeys) {
    const messages = new Map(this.messageCache);
    const placedKeys = Array.from(messages.keys()).filter(key => !unplacedKeys.has(key));
    const timeOf = key => this.getRangeTimestamp(messages.get(key)?.timestamp);
    const order = mergeKeyOrder(placedKeys, visibleKeys, (keys, pending) => {
      const firstTime = pending.map(timeOf).find(time => time !== null) ?? null;
      const index = firstTime === null ? -1 : keys.findIndex(key => (timeOf(key) ?? -Infinity) > firstTime);
      return index < 0 ? keys.length : index;
    });
    this.messageCache.clear();
    order.forEach(key => this.messageCache.set(key, messages.get(key)));
  }

  scheduleCacheSave(delay = 500) {
    clearTimeout(this.cacheSaveTimer);
    this.cacheSaveTimer = setTimeout(() => {
      this.cacheSaveTimer = null;
      this.saveCachedMessages();
    }, delay);
  }

  async flushCachedMessages() {
    clearTimeout(this.cacheSaveTimer);
    this.cacheSaveTimer = null;
    await this.saveCachedMessages();
  }

  getLiveMediaItems(message) {
    const addSlots = (items, role) => {
      const nextIndexes = new Map();
      const groupIndexes = new Map();
      return items.map(media => {
        const kind = media.kind || 'unknown';
        const groupKind = kind === 'image' && media.isVideoPoster ? 'video-poster' : kind;
        const sourceKey = media.stableAttachmentId || media.attachmentKey || media.src || 'index:' + nextIndexes.get(groupKind);
        const groupKey = groupKind + '|' + sourceKey;
        let renditionIndex = groupIndexes.get(groupKey);
        if (!Number.isInteger(renditionIndex)) {
          const fallbackIndex = nextIndexes.get(groupKind) || 0;
          renditionIndex = Number.isInteger(media.index) ? media.index : fallbackIndex;
          groupIndexes.set(groupKey, renditionIndex);
          nextIndexes.set(groupKind, Math.max(fallbackIndex + 1, renditionIndex + 1));
        }
        const index = Number.isInteger(media.index) ? media.index : renditionIndex;
        return {
          ...media,
          role,
          index,
          renditionGroupId: media.renditionGroupId || groupKind + ':index:' + renditionIndex
        };
      });
    };

    return [
      ...addSlots(this.getMediaForMessage(message), 'attachment'),
      ...addSlots(this.getQuotedMediaForMessage(message), 'quoted')
    ];
  }


  async captureVisibleHistoryMedia(sync) {
    const visibleMessages = this.scanVisibleMessages().filter(message =>
      (!sync.range || this.isMessageInDateRange(message, sync.range)) &&
      message.element instanceof Element && document.contains(message.element));
    sync.mediaCaptureAttempts ||= new Map();
    for (const message of visibleMessages) {
      if (sync.cancelled || this.chatId !== sync.chatId) break;
      const key = this.getPersistentMessageKey(message);
      const attempts = sync.mediaCaptureAttempts.get(key) || 0;
      if (attempts >= 2) continue;
      const live = this.getLiveMediaItems(message);
      const album = this.findAlbumMoreTile(message.element);
      if (!live.length && !album) continue;
      sync.mediaCaptureAttempts.set(key, attempts + 1);
      sync.stage = 'capturingMedia';
      this.updateHistorySyncUI();
      try {
        // Capture while each bubble is still rendered. Waiting until scrolling
        // finishes loses the hidden album members and no-href document controls.
        const result = await this.collectMediaAssets([message], {
          includeVideos: sync.exportFormat !== 'docx', includeOther: sync.exportFormat !== 'docx'
        });
        sync.imageCaptured = (sync.imageCaptured || 0) + result.assets.filter(asset => asset.kind === 'image').length;
        sync.videoCaptured = (sync.videoCaptured || 0) + result.assets.filter(asset => asset.kind === 'video').length;
        sync.videoUnavailable = (sync.videoUnavailable || 0) + result.unavailableVideos;
        if (!result.incompleteAlbums && !result.unavailableAttachments && !result.unavailableVideos) sync.mediaCaptureAttempts.set(key, 2);
      } catch (error) { console.warn('Unable to cache visible message attachments:', error); }
      finally { delete message.exportMedia; delete message.exportFailures; }
    }
  }

  async loadAllMessages({ restorePosition = true, range = null, exportFormat = 'html' } = {}) {
    if (this.historySync?.active) return this.historySync.promise;

    const chatContainer = this.getHistoryScrollContainer();
    if (!chatContainer) {
      throw new Error(t('errorHistoryContainer'));
    }

    const sync = {
      id: ++this.historySyncSequence,
      active: true,
      cancelled: false,
      cancelReason: '',
      chatId: this.chatId,
      count: this.messageCache.size,
      oldestTimestamp: '',
      range,
      exportFormat,
      imageCaptured: 0,
      videoCaptured: 0,
      videoUnavailable: 0,
      stage: 'starting',
      promise: null
    };
    this.historySync = sync;
    this.historyVideoCaptureAttempts.clear();

    sync.promise = this.runHistorySync(sync, chatContainer, { restorePosition });
    return sync.promise;
  }

  async runHistorySync(sync, initialContainer, { restorePosition }) {
    const initialScrollTop = initialContainer.scrollTop;
    const initialBottomDistance = Math.max(0, initialContainer.scrollHeight - initialContainer.clientHeight - initialScrollTop);
    const initialAnchor = this.captureHistoryScrollAnchor(initialContainer);
    let container = initialContainer;
    let previousSnapshot = this.getVisibleHistorySnapshot(container);
    let previousCount = this.messageCache.size;
    let stableTopChecks = 0;
    let cycle = 0;
    let lastCheckpointAt = Date.now();
    let lastPhoneHistoryRequestAt = 0;

    // A range export starts from the newest end of the conversation. This
    // guarantees coverage even if the user was reading an older point when
    // export began; the original reading position is restored in finally.
    if (sync.range) {
      container.scrollTop = container.scrollHeight;
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
      await this.sleep(650);
      const latestContainer = this.getHistoryScrollContainer();
      if (latestContainer) container = latestContainer;
      previousSnapshot = this.getVisibleHistorySnapshot(container);
    }

    this.refreshMessageCache();
    await this.captureVisibleHistoryMedia(sync);
    this.updateHistorySyncProgress(sync, previousSnapshot, 'scrolling');
    console.log(sync.range ? 'Starting date-range history synchronization...' : 'Starting continuous history synchronization...');

    try {
      let reachedRangeStart = this.hasReachedRangeStart(previousSnapshot, sync.range);
      while (!sync.cancelled && !reachedRangeStart) {
        if (this.chatId !== sync.chatId || this.getCurrentChatId() !== sync.chatId) {
          this.cancelHistorySync('chat-change');
          break;
        }

        const latestContainer = this.getHistoryScrollContainer();
        if (latestContainer) container = latestContainer;

        const beforeTop = container.scrollTop;
        const nearTopBefore = beforeTop <= Math.max(4, container.clientHeight * 0.01);
        // Range sync favors a wider overlap between virtual-list snapshots.
        // It costs a few more cycles but prevents WhatsApp height corrections
        // from skipping a sparsely populated boundary day.
        const scrollRatio = sync.range ? 0.5 : 0.78;
        const scrollStep = Math.max(320, Math.floor(container.clientHeight * scrollRatio));
        const targetTop = nearTopBefore ? 0 : Math.max(0, beforeTop - scrollStep);
        const olderMessagesButton = nearTopBefore ? this.getOlderMessagesButton(container) : null;
        const canRequestPhoneHistory = olderMessagesButton && Date.now() - lastPhoneHistoryRequestAt >= 12000;
        const waitMs = canRequestPhoneHistory
          ? 6500
          : nearTopBefore
          ? Math.min(4800, 1900 + (stableTopChecks * 700))
          : 1600;

        if (canRequestPhoneHistory) {
          lastPhoneHistoryRequestAt = Date.now();
          this.updateHistorySyncProgress(sync, previousSnapshot, 'requestingPhone');
        }
        const activity = await this.waitForHistoryAction(
          container,
          () => canRequestPhoneHistory ? olderMessagesButton.click() : (container.scrollTop = targetTop),
          waitMs,
          sync
        );
        if (sync.cancelled) break;

        const cacheResult = this.refreshMessageCache();
        await this.captureVisibleHistoryMedia(sync);
        const snapshot = this.getVisibleHistorySnapshot(container);
        const oldestChanged = Boolean(snapshot.oldestKey && snapshot.oldestKey !== previousSnapshot.oldestKey);
        const cacheGrew = cacheResult.total > previousCount;
        const nearTopAfter = container.scrollTop <= Math.max(4, container.clientHeight * 0.01);
        const loading = this.isHistoryLoading(container);
        const olderHistoryAvailable = Boolean(this.getOlderMessagesButton(container));
        const stillChanging = activity.mutations > 0 || oldestChanged || cacheGrew;

        if (nearTopAfter && !loading && !olderHistoryAvailable && !stillChanging) {
          stableTopChecks++;
        } else {
          stableTopChecks = 0;
        }

        previousSnapshot = snapshot;
        previousCount = cacheResult.total;
        reachedRangeStart = this.hasReachedRangeStart(snapshot, sync.range);
        cycle++;
        this.updateHistorySyncProgress(sync, snapshot,
          olderHistoryAvailable ? 'waitingPhone' : loading ? 'waiting' : 'scrolling');
        console.log(`History cycle ${cycle}: ${cacheResult.total} cached, top=${Math.round(container.scrollTop)}, mutations=${activity.mutations}, stable=${stableTopChecks}`);

        // Persist a checkpoint during very long conversations. This also
        // means stopping, refreshing, or a transient page failure loses at
        // most a short portion of the traversal rather than the entire run.
        if (Date.now() - lastCheckpointAt >= 15000) {
          await this.flushCachedMessages();
          lastCheckpointAt = Date.now();
        }

        // A single quiet check is not enough: WhatsApp can pause between its
        // network response and the virtual-list re-render. Four progressively
        // longer quiet checks at the real top avoid that false completion.
        if (reachedRangeStart || stableTopChecks >= 4) break;
      }

      this.refreshMessageCache();
      await this.flushCachedMessages();

      return {
        status: sync.cancelled ? 'cancelled' : 'complete',
        reason: sync.cancelReason,
        count: this.messageCache.size,
        imageCaptured: sync.imageCaptured || 0,
        videoCaptured: sync.videoCaptured || 0,
        videoUnavailable: sync.videoUnavailable || 0
      };
    } finally {
      if (restorePosition && !['chat-change', 'cache-clear'].includes(sync.cancelReason) && this.chatId === sync.chatId) {
        await this.restoreHistoryScrollPosition(container, {
          initialScrollTop,
          initialBottomDistance,
          initialAnchor
        });
        this.refreshMessageCache();
      }

      sync.active = false;
      if (this.historySync?.id === sync.id) this.historySync = null;
      this.updateCacheIndicator();
      this.updateHistorySyncUI();
    }
  }

  cancelHistorySync(reason = 'user') {
    if (!this.historySync?.active) return false;
    this.historySync.cancelled = true;
    this.historySync.cancelReason = reason;
    this.historySync.stage = 'stopping';
    this.updateHistorySyncUI();
    return true;
  }

  waitForHistoryAction(container, action, maxWaitMs, sync) {
    return new Promise(resolve => {
      let mutations = 0;
      let lastMutationAt = 0;
      const startedAt = Date.now();
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearInterval(pollTimer);
        clearTimeout(maxTimer);
        resolve({ mutations });
      };

      const observer = new MutationObserver(records => {
        mutations += records.length;
        lastMutationAt = Date.now();
      });
      observer.observe(container, { childList: true, subtree: true, characterData: true });

      const pollTimer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (sync.cancelled || (mutations > 0 && elapsed >= 450 && Date.now() - lastMutationAt >= 400)) {
          finish();
        }
      }, 100);
      const maxTimer = setTimeout(finish, maxWaitMs);

      action();
      container.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
  }

  getHistoryScrollContainer() {
    const baseSelectors = [
      '[data-testid="conversation-panel-messages"]',
      '[data-testid="conversation-panel"] [data-testid="msg-list"]',
      '[data-testid="conversation-panel"] .copyable-area',
      '#main .copyable-area',
      '[data-testid="conversation-panel"]',
      '#main'
    ];
    const candidates = new Set();

    for (const selector of baseSelectors) {
      const base = document.querySelector(selector);
      if (!base) continue;
      candidates.add(base);
      base.querySelectorAll('div').forEach(node => {
        if (node.querySelector('.message-in, .message-out, [data-testid="msg-container"], [data-testid^="conv-msg-"]') ||
            node.matches('[role="application"], [aria-label], [data-testid="conversation-panel-messages"]')) {
          candidates.add(node);
        }
      });
    }

    const scrollable = Array.from(candidates).filter(node => {
      const style = getComputedStyle(node);
      const canScroll = /auto|scroll/.test(style.overflowY) || node.scrollHeight > node.clientHeight + 4;
      return canScroll && node.clientHeight > 180 &&
             node.querySelector('.message-in, .message-out, [data-testid="msg-container"], [data-testid^="conv-msg-"]');
    });

    return scrollable.sort((a, b) => {
      const aScore = (a.scrollHeight - a.clientHeight) + a.clientHeight * 2;
      const bScore = (b.scrollHeight - b.clientHeight) + b.clientHeight * 2;
      return bScore - aScore;
    })[0] || this.getChatContainer();
  }

  getVisibleHistorySnapshot(container) {
    // Reuse the same message parser as the cache. Raw [data-testid^="conv-msg-"]
    // traversal is intentionally avoided here because WhatsApp can render
    // nested reply/preview structures whose timestamp is not the timestamp of
    // the containing message. A quoted older date must never terminate a range
    // sync early.
    const visibleMessages = this.scanVisibleMessages().filter(message =>
      message.element instanceof Element && container.contains(message.element)
    );
    const datedMessages = visibleMessages.map(message => ({
      message,
      timestamp: this.getRangeTimestamp(message.timestamp)
    })).filter(entry => entry.timestamp !== null)
      .sort((a, b) => a.timestamp - b.timestamp);
    const oldestMessage = datedMessages[0]?.message || visibleMessages[0] || null;
    return {
      oldestKey: oldestMessage?.element ? this.getHistoryElementKey(oldestMessage.element) : '',
      oldestTimestamp: oldestMessage?.timestamp || '',
      visibleCount: visibleMessages.length
    };
  }

  getHistoryElementKey(element) {
    const stableId = this.getStableMessageId(element);
    if (stableId) return `id:${stableId}`;
    const preText = element.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text') || '';
    const text = this.extractMessageText(element).replace(/\s+/g, ' ').slice(0, 120);
    return `${preText}|${text}|${this.extractTimestamp(element)}`;
  }

  isHistoryLoading(container) {
    const loaders = container.querySelectorAll('[data-testid*="spinner" i], [data-testid*="loader" i], [role="progressbar"], progress');
    return Array.from(loaders).some(loader => {
      const rect = loader.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.bottom >= containerRect.top && rect.top <= containerRect.top + containerRect.height * 0.35;
    });
  }

  getOlderMessagesButton(container) {
    const patterns = [
      /older messages/i,
      /较早的消息/,
      /mensajes (?:más )?antiguos/i,
      /mensagens mais antigas/i,
      /messages plus anciens/i,
      /ältere nachrichten/i,
      /messaggi (?:più vecchi|meno recenti)/i
    ];

    return Array.from(container.querySelectorAll('button')).find(button => {
      const label = `${button.innerText || ''} ${button.getAttribute('aria-label') || ''}`.trim();
      if (!patterns.some(pattern => pattern.test(label))) return false;
      const rect = button.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.top <= containerRect.top + containerRect.height * 0.35;
    }) || null;
  }

  captureHistoryScrollAnchor(container) {
    const containerTop = container.getBoundingClientRect().top;
    const candidates = Array.from(container.querySelectorAll('[data-id], [data-message-id], [data-msg-id], [data-testid^="conv-msg-"]'))
      .filter(node => node.querySelector('.message-in, .message-out, [data-testid="msg-container"]') ||
                      node.matches('.message-in, .message-out, [data-testid^="conv-msg-"]'))
      .map(node => ({ node, distance: Math.abs(node.getBoundingClientRect().top - containerTop) }))
      .sort((a, b) => a.distance - b.distance);
    const anchor = candidates[0]?.node;
    return anchor ? {
      key: this.getStableMessageId(anchor),
      offset: anchor.getBoundingClientRect().top - containerTop
    } : null;
  }

  async restoreHistoryScrollPosition(container, state) {
    const targetTop = Math.max(0, container.scrollHeight - container.clientHeight - state.initialBottomDistance);
    container.scrollTop = targetTop;
    await this.sleep(450);

    if (!state.initialAnchor?.key) return;
    const escapedId = typeof CSS !== 'undefined' && CSS.escape
      ? CSS.escape(state.initialAnchor.key)
      : state.initialAnchor.key.replace(/["\\]/g, '\\$&');
    const anchor = container.querySelector(`[data-id="${escapedId}"], [data-message-id="${escapedId}"], [data-msg-id="${escapedId}"]`);
    if (!anchor) return;

    const currentOffset = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top;
    container.scrollTop += currentOffset - state.initialAnchor.offset;
  }

  updateHistorySyncProgress(sync, snapshot, stage) {
    if (!sync) return;
    sync.count = this.messageCache.size;
    sync.oldestTimestamp = snapshot?.oldestTimestamp || sync.oldestTimestamp || '';
    sync.stage = stage;
    if (sync.range) {
      this.showExportProgress(sync.oldestTimestamp
        ? t('exportLoadingMessagesProgress', [sync.oldestTimestamp])
        : t('exportLoadingMessages'));
    }
    this.updateHistorySyncUI();
  }

  updateHistorySyncUI() {
    const button = document.getElementById('load-full-history');
    const status = document.getElementById('history-sync-status');
    if (!button || !status) return;
    this.updateChatActions();

    const sync = this.historySync;
    if (!sync?.active) {
      button.textContent = t('menuLoadHistory');
      button.classList.remove('is-syncing');
      status.hidden = true;
      status.textContent = '';
      return;
    }

    button.classList.add('is-syncing');
    button.textContent = sync.stage === 'stopping'
      ? t('historyStopping')
      : t('menuStopHistory');
    // While stopping, the button label already says so.
    status.hidden = sync.stage === 'stopping';
    const statusKeys = {
      requestingPhone: 'historySyncWaitingPhone',
      waitingPhone: 'historySyncWaitingPhone',
      waiting: 'historySyncWaiting',
      capturingMedia: 'historySyncCapturing'
    };
    status.textContent = t(statusKeys[sync.stage] || 'historySyncProgress', [
      String(sync.count),
      sync.oldestTimestamp || t('historyDateUnknown')
    ]);
  }

  getChatContainer() {
    // Try multiple selectors to find the chat container
    const selectors = [
      '[data-testid="conversation-panel-messages"]',
      '[data-testid="conversation-panel"] [data-testid="msg-list"]',
      '[data-testid="conversation-panel"] .copyable-area',
      '#main .copyable-area',
      '[data-testid="conversation-panel"]',
      '#main',
      '.two .two-3 .two-1'
    ];

    for (const selector of selectors) {
      const container = document.querySelector(selector);
      if (container) {
        console.log(`Found chat container with selector: ${selector}`);
        return container;
      }
    }

    console.log('No chat container found');
    return null;
  }

  isIncomingMessage(container) {
    return container.classList.contains('message-in') ||
           container.querySelector('.message-in') ||
           container.closest('.message-in') ||
           !this.isOutgoingMessage(container) && container.querySelector('[data-testid="msg-container"]');
  }

  isOutgoingMessage(container) {
    return container.classList.contains('message-out') ||
           container.querySelector('.message-out') ||
           container.closest('.message-out') ||
           container.querySelector('[data-testid="msg-container"]')?.closest('.message-out');
  }

  extractMessageText(container, { excludeQuoted = false } = {}) {
    // Try multiple selectors to get message text
    const textSelectors = [
      '.selectable-text:not([data-testid="msg-meta"])',
      '[data-testid="conversation-text"]',
      '.copyable-text .selectable-text',
      '[data-testid="msg-text"]',
      '.quoted-mention',
      'span._ao3e'
    ];

    let text = '';
    
    for (const selector of textSelectors) {
      const elements = container.querySelectorAll(selector);
      elements.forEach(el => {
        if (excludeQuoted && this.findQuotedMessageContainer(container)?.contains(el)) return;
        const elementText = this.getNodeText(el).trim();
        if (elementText && !text.includes(elementText) && !this.isBubbleChrome(elementText, el)) {
          text += elementText + ' ';
        }
      });
    }

    return text.trim();
  }

  extractTimestamp(container) {
    const timeSelectors = [
      '[data-testid="msg-time"]',
      '.x1rg5ohu',
      '._ao3e time',
      '[aria-label*=":"]',
      '.copyable-text[data-pre-plain-text] .x1c4vz4f.x2lah0s',
      'span[title*=":"]'
    ];

    for (const selector of timeSelectors) {
      let timestamp = '';
      for (const timeElement of container.querySelectorAll(selector)) {
        const timeText = timeElement.textContent || 
                        timeElement.getAttribute('aria-label') || 
                        timeElement.getAttribute('title');
        const candidate = this.normalizeTimestampValue(timeText);
        // Video bubbles place a "msg-video" icon and the real message time
        // under the same generated class. Keep scanning to obtain the last
        // valid clock value rather than stopping at the first icon node.
        if (candidate) timestamp = candidate;
      }
      if (timestamp) return timestamp;
    }

    // Try to extract from data-pre-plain-text attribute
    const preTextElement = container.querySelector('[data-pre-plain-text]');
    if (preTextElement) {
      const preText = preTextElement.getAttribute('data-pre-plain-text');
      const timeMatch = preText?.match(/\[([^\]]+)\]/);
      const timestamp = this.normalizeTimestampValue(timeMatch?.[1]);
      if (timestamp) return timestamp;
    }

    return '';
  }

  normalizeTimestampValue(value) {
    const source = String(value || '').trim();
    if (!source) return '';

    // Nodes in forwarded/video messages can contain icon labels, the video's
    // duration and the message time in one string (e.g. "0:0311:31"). The
    // final clock value is WhatsApp's message timestamp; earlier values are
    // media durations and must not affect chronological sorting.
    const time = getLastClock(source);
    if (!time) return '';
    const date = this.getDatePart(source);
    return date ? `${time}, ${date}` : time;
  }

  extractSender(container, isIncoming) {
    if (!isIncoming) return 'You';

    // Try to extract sender from group chat
    const senderSelectors = [
      '[data-testid="msg-meta-sender"]',
      '.copyable-text[data-pre-plain-text]',
      '[data-testid="contact-name"]',
      '[data-testid="author"]'
    ];
    const quoted = this.findQuotedMessageContainer(container);

    for (const selector of senderSelectors) {
      const senderElement = Array.from(container.querySelectorAll(selector)).find(node => !quoted?.contains(node));
      if (senderElement) {
        const preText = senderElement.getAttribute('data-pre-plain-text');
        if (preText) {
          const match = preText.match(/\] (.+?):/);
          if (match) return match[1];
        }
        
        const senderText = senderElement.textContent?.trim();
        if (senderText && !isClockLabel(senderText)) {
          return senderText;
        }
      }
    }

    return 'Contact';
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async loadFullHistory() {
    if (this.historySync?.active) {
      this.cancelHistorySync('user');
      return;
    }

    try {
      const result = await this.loadAllMessages();

      if (result.status === 'complete') {
        this.showNotification(
          this.describeResult(t('notifyLoadedHistoryDone', [String(result.count)]), result.videoUnavailable),
          result.videoUnavailable > 0 ? 'warning' : 'success'
        );
      } else if (result.reason === 'user') {
        this.showNotification(t('notifyHistoryStopped', [String(result.count)]), 'info');
      }
    } catch (error) {
      console.error('Error loading full history:', error);
      const detail = error instanceof Error && error.message ? `: ${error.message}` : '';
      this.showNotification(`${t('errorLoadHistory')}${detail}`, 'error');
    } finally {
      this.clearExportProgress();
    }
  }

  // One line for the outcome. The archive itself marks every missing item.
  describeResult(summary, missingItems = 0, incompleteAlbums = 0) {
    if (missingItems > 0) return summary + t('resultMissingItems', [String(missingItems)]);
    if (incompleteAlbums > 0) return summary + t('resultIncompleteAlbums', [String(incompleteAlbums)]);
    return summary;
  }

  async clearMessageCache() {
    try {
      const activeSync = this.historySync?.active ? this.historySync.promise : null;
      this.cancelHistorySync('cache-clear');
      if (activeSync) await activeSync;
      this.messageCache.clear();
      this.videoBlobCache.clear();
      this.historyVideoCaptureAttempts.clear();
      const cacheKey = this.getCacheKey();
      const [, mediaCleared] = await Promise.all([
        chrome.storage.local.remove([cacheKey]),
        this.clearPersistentMediaForChat(this.chatId)
      ]);
      if (!mediaCleared) throw new Error('Cached media could not be removed');
      this.updateCacheIndicator(); // Update UI
      this.showNotification(t('notifyCacheCleared'), 'success');
    } catch (error) {
      console.error('Error clearing cache:', error);
      this.showNotification(t('errorClearCache'), 'error');
    }
  }

  formatConversationForAI(messages, instructions = '') {
    const messageCount = messages.length;
    let conversation = `WhatsApp Conversation Export (${messageCount} messages):\n`;
    conversation += `Generated on: ${new Date().toLocaleString()}\n\n`;
    
    if (messageCount === 0) {
      conversation += "No messages found in this conversation.\n";
      return conversation;
    }
    
    // Add conversation context
    const firstMessage = messages[0];
    const lastMessage = messages[messageCount - 1];
    conversation += `Conversation timeframe: ${firstMessage.timestamp} to ${lastMessage.timestamp}\n`;
    
    conversation += `Recent messages (showing ${Math.min(100, messageCount)} most recent):\n\n`;
    const messagesToShow = messages.slice(-100);
    messagesToShow.forEach(msg => {
      conversation += `[${msg.timestamp}] ${msg.sender}: ${msg.text}\n`;
    });

    if (instructions && instructions.trim() !== '') {
      conversation += `\n--- Instructions for next message ---\n`;
      conversation += `${instructions.trim()}\n`;
      conversation += `--- End instructions ---\n`;
    }
    
    return conversation;
  }

  async exportConversation() {
    let exportStarted = false;
    let selection = null;
    let mediaExportSummary = null;
    let exportMessages = [];
    let exportChatId = this.chatId;
    try {
      selection = await this.showExportFormatDialog();
      if (!selection) return;
      exportStarted = true;
      // The user can open another chat while media is being collected. Keep the
      // identity of the exported chat for the file name and the cleanup.
      exportChatId = this.chatId;
      const title = this.getConversationTitle();

      if (selection.range) {
        const activeSync = this.historySync?.active ? this.historySync.promise : null;
        if (activeSync) {
          this.cancelHistorySync('range-export');
          await activeSync;
        }
        this.showExportProgress(t('exportLoadingMessages'));
        const syncResult = await this.loadAllMessages({ range: selection.range, exportFormat: selection.format });
        if (syncResult.status !== 'complete') {
          this.showNotification(t('notifyRangeExportStopped'), 'info');
          return;
        }
      }

      // A blank range uses the current cache immediately. A selected range has
      // already completed its bounded, user-requested traversal above.
      const cachedMessages = await this.extractMessages(true); // Pass true for full export
      const messages = this.filterMessagesByDateRange(cachedMessages, selection.range);
      exportMessages = messages;
      if (messages.length === 0) {
        this.showNotification(t(selection.range ? 'errorNoMessagesInRange' : 'exportCacheEmpty'), 'info');
        return;
      }

      if (selection.format === 'html') {
        mediaExportSummary = await this.exportHtmlArchive(messages, selection.range, title);
      } else {
        await this.exportWordDocument(messages, selection.range, title);
      }

      this.clearExportProgress();
      const missingItems = (mediaExportSummary?.unavailableVideos || 0) + (mediaExportSummary?.unavailableAttachments || 0);
      const incompleteAlbums = mediaExportSummary?.incompleteAlbums || 0;
      this.showNotification(
        this.describeResult(t('notifyExportSuccess', [String(messages.length)]), missingItems, incompleteAlbums),
        missingItems || incompleteAlbums ? 'warning' : 'success'
      );
    } catch (error) {
      console.error('Export error:', error);
      this.clearExportProgress();
      const detail = error instanceof Error && error.message ? `: ${error.message}` : '';
      this.showNotification(`${t('errorExport')}${detail}`, 'error');
    } finally {
      this.clearExportProgress();
      exportMessages.forEach(message => { delete message.exportMedia; delete message.exportFailures; });
      // Whether the export succeeded or failed, the decrypted media persisted
      // for it must not stay on disk. A cancelled dialog skips this on purpose:
      // nothing was exported, so the warm media cache stays useful.
      if (exportStarted) {
        await this.wipeExportMediaFootprint([exportChatId, ...exportMessages.map(message => message.chatId)]);
      }
    }
  }

  getCachedHistorySummary() {
    this.refreshMessageCache();
    const messages = this.sortMessages(this.deduplicateMessages(Array.from(this.messageCache.values())));
    if (messages.length === 0) {
      return { count: 0, range: t('exportCacheEmpty') };
    }

    const first = messages.find(message => this.parseTimestamp(message.timestamp) !== Number.MAX_SAFE_INTEGER);
    const last = [...messages].reverse().find(message => this.parseTimestamp(message.timestamp) !== Number.MAX_SAFE_INTEGER);
    const range = first && last
      ? `${first.timestamp || t('historyDateUnknown')} → ${last.timestamp || t('historyDateUnknown')}`
      : t('historyDateUnknown');
    return { count: messages.length, range };
  }

  getMessageCoverage(messages) {
    const dated = this.sortMessages(messages).filter(message =>
      this.getRangeTimestamp(message.timestamp) !== null
    );
    return dated.length > 0 ? { first: dated[0], last: dated.at(-1) } : null;
  }

  showExportFormatDialog() {
    return new Promise(resolve => {
      const summary = this.getCachedHistorySummary();
      const modal = document.createElement('div');
      modal.className = 'ai-modal';
      modal.id = 'export-format-modal';
      modal.innerHTML = `
        <div class="ai-modal-content">
          <div class="export-format-header">
            <h3>${t('exportFormatTitle')}</h3>
            <div class="export-cache-summary">${this.escapeHtml(summary.count > 0
              ? t('exportCacheSummary', [String(summary.count), summary.range])
              : t('exportCacheEmpty'))}</div>
          </div>
          <div class="export-date-range">
            <div class="export-date-range-heading">
              <strong>${t('exportDateRangeTitle')}</strong>
            </div>
            <div class="export-date-fields">
              <label>
                <span>${t('exportStartDate')}</span>
                <input id="export-start-date" type="date">
              </label>
              <span class="export-date-arrow" aria-hidden="true">→</span>
              <label>
                <span>${t('exportEndDate')}</span>
                <input id="export-end-date" type="date">
              </label>
            </div>
            <p class="export-date-hint">${t('exportDateRangeHint')}</p>
            <div id="export-date-error" class="export-date-error" hidden></div>
          </div>
          <div class="export-format-options">
            <button id="export-html" class="export-format-option export-format-option-html">
              <span class="export-format-badge">HTML</span>
              <span class="export-format-copy">
                <strong>${t('exportHtmlTitle')}</strong>
                <small>${t('exportHtmlDetail')}</small>
              </span>
              <span class="export-format-arrow" aria-hidden="true">→</span>
            </button>
            <button id="export-word" class="export-format-option export-format-option-word">
              <span class="export-format-badge">DOCX</span>
              <span class="export-format-copy">
                <strong>${t('exportWordTitle')}</strong>
                <small>${t('exportWordDetail')}</small>
              </span>
              <span class="export-format-arrow" aria-hidden="true">→</span>
            </button>
          </div>
          <div class="export-format-footer"><button id="cancel-export">${t('btnCancel')}</button></div>
        </div>
      `;

      const today = new Date();
      const todayDate = [
        today.getFullYear(),
        String(today.getMonth() + 1).padStart(2, '0'),
        String(today.getDate()).padStart(2, '0')
      ].join('-');
      modal.querySelector('#export-start-date').value = todayDate;
      modal.querySelector('#export-end-date').value = todayDate;

      const previousFocus = document.activeElement;
      const close = result => {
        window.whatsappAIEscapeHandler = null;
        if (document.body.contains(modal)) document.body.removeChild(modal);
        if (previousFocus?.isConnected) previousFocus.focus?.({ preventScroll: true });
        resolve(result);
      };

      const chooseFormat = format => {
        const startDate = modal.querySelector('#export-start-date').value;
        const endDate = modal.querySelector('#export-end-date').value;
        const error = modal.querySelector('#export-date-error');
        error.hidden = true;
        error.textContent = '';

        // Both dates are prefilled with today. Clearing the start date is enough
        // to ask for every cached message instead of a range.
        if (!startDate && endDate === todayDate) {
          close({ format, range: null });
          return;
        }
        if (Boolean(startDate) !== Boolean(endDate)) {
          error.textContent = t('exportDateRangeRequired');
          error.hidden = false;
          return;
        }
        const range = this.createExportDateRange(startDate, endDate);
        if (startDate && !range) {
          error.textContent = t('exportDateRangeInvalid');
          error.hidden = false;
          return;
        }
        close({ format, range });
      };

      modal.querySelector('#export-html').addEventListener('click', () => chooseFormat('html'));
      modal.querySelector('#export-word').addEventListener('click', () => chooseFormat('docx'));
      modal.querySelector('#cancel-export').addEventListener('click', () => close(null));
      modal.addEventListener('click', event => {
        if (event.target === modal) close(null);
      });

      document.body.appendChild(modal);
      // Take the focus from the chat's input box, so keys typed while the dialog
      // is open do not reach the conversation behind it.
      modal.tabIndex = -1;
      modal.focus({ preventScroll: true });
      // escape-guard.js calls this instead of letting WhatsApp close the chat.
      window.whatsappAIEscapeHandler = () => close(null);
    });
  }

  getConversationTitle() {
    return document.querySelector('[data-testid="conversation-info-header-chat-title"]')?.textContent?.trim() || '';
  }

  getExportFilePrefix(range = null, title = this.getConversationTitle()) {
    const safeTitle = title.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 80) || 'conversation';
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    const rangePart = range ? '-' + range.startDate + '-to-' + range.endDate : '';
    return 'whatsapp-' + safeTitle + rangePart + '-' + date;
  }

  downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Keep large DOCX/ZIP object URLs alive long enough for Chrome's download
    // service to acquire them. Revoking after one second can cancel a large
    // local download before it has actually started.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  getMediaForMessage(message) {
    const cachedMedia = message.media || [];
    const visibleMedia = message.element instanceof Element
      ? this.extractMediaFromElement(message.element, { excludeQuoted: true })
      : [];
    const seenSources = new Set();

    return [...visibleMedia, ...cachedMedia].filter(media => {
      if (!media?.src || seenSources.has(media.src)) return false;
      seenSources.add(media.src);
      return true;
    });
  }

  getQuotedMediaForMessage(message) {
    const cachedMedia = message.quote?.media || [];
    const visibleQuote = message.element instanceof Element
      ? this.extractQuotedMessage(message.element)
      : null;
    const visibleMedia = visibleQuote?.media || [];
    const seenSources = new Set();

    if (visibleQuote && message.quote) {
      message.quote.sender = visibleQuote.sender || message.quote.sender;
      message.quote.text = visibleQuote.text || message.quote.text;
      message.quote.mediaHint = visibleQuote.mediaHint || message.quote.mediaHint;
      message.quote.media = [...visibleMedia, ...cachedMedia];
    }

    return [...visibleMedia, ...cachedMedia].filter(media => {
      if (!media?.src || seenSources.has(media.src)) return false;
      seenSources.add(media.src);
      return true;
    });
  }

  getMediaExtension(mimeType, kind, filename = '') {
    const namedExtension = String(filename).match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase();
    const extensions = {
      'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
      'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/tiff': 'tif',
      'image/bmp': 'bmp', 'image/x-ms-bmp': 'bmp',
      'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv', 'video/quicktime': 'mov',
      'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/opus': 'opus',
      'audio/wav': 'wav', 'application/pdf': 'pdf'
    };
    const normalized = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
    return extensions[normalized] || namedExtension || (kind === 'video' ? 'bin' : kind === 'image' ? 'jpg' : 'bin');
  }


  isVisibleElement(element) {
    if (!(element instanceof Element) || element.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  getVideoCacheKey(message, index = 0, media = null) {
    return (message?.chatId || this.chatId || 'no-chat') + '|' + this.createMessageId(message) + '|video:' + this.getPersistentMediaIdentity(media, index);
  }

  async retainCapturedVideo(message, captured, index = 0, media = {}) {
    if (!captured?.blob || captured.blob.size < 128) return null;
    const record = {
      blob: captured.blob,
      src: captured.src || '',
      mimeType: captured.mimeType || captured.blob.type || 'video/mp4'
    };
    this.videoBlobCache.set(this.getVideoCacheKey(message, index, media), record);
    await this.persistMediaAsset(message, {
      ...media,
      kind: 'video',
      src: record.src || media.src || '',
      mimeType: record.mimeType
    }, record.blob, { role: 'attachment', index });
    return record;
  }

  async requestCapturedVideoBlob(contextKey, urls = [], timeoutMs = 800) {
    window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'ping-media-hook' }, location.origin);
    if (!this.mediaHookReady) await this.sleep(80);
    if (!this.mediaHookReady) return null;

    const requestId = `video-${Date.now()}-${++this.videoCaptureSequence}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingVideoCaptureRequests.delete(requestId);
        window.postMessage({
          source: MEDIA_CONTENT_SOURCE,
          type: 'cancel-video-request',
          requestId
        }, location.origin);
        resolve(null);
      }, timeoutMs);

      this.pendingVideoCaptureRequests.set(requestId, { resolve, timer });
      window.postMessage({
        source: MEDIA_CONTENT_SOURCE,
        type: 'request-video-blob',
        requestId,
        contextKey,
        urls,
        timeoutMs
      }, location.origin);
    });
  }

  async requestCapturedAttachmentBlob(contextKey, media, timeoutMs = 15000) {
    const requestId = 'attachment-' + Date.now() + '-' + (++this.videoCaptureSequence);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingVideoCaptureRequests.delete(requestId);
        window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'cancel-attachment-request', requestId }, location.origin);
        resolve(null);
      }, timeoutMs);
      this.pendingVideoCaptureRequests.set(requestId, { resolve, timer, kind: media.kind, contextKey });
      window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'request-attachment-blob', requestId,
        contextKey, kind: media.kind, timeoutMs }, location.origin);
    });
  }

  async beginAttachmentCapture(contextKey, media) {
    this.pendingCaptureContexts ||= new Map();
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pendingCaptureContexts.delete(contextKey); resolve(false); }, 1000);
      this.pendingCaptureContexts.set(contextKey, () => { clearTimeout(timer); resolve(true); });
      window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'begin-attachment-capture', contextKey,
        kind: media.kind, filename: media.filename || '', mimeType: media.mimeType || '' }, location.origin);
    });
  }

  getAttachmentPreviewRoots(media) {
    const normalize = value => String(value || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
    const filename = normalize(media.filename);
    const pdf = /\.pdf$/i.test(media.filename || '') || /^application\/pdf\b/i.test(media.mimeType || '');
    const selector = '[data-testid*="document-preview" i], [data-testid*="document-viewer" i], [data-testid*="file-viewer" i], [data-testid*="pdf-viewer" i], [data-testid*="pdf-preview" i], [data-testid*="media-viewer" i], [role="dialog"], [aria-modal="true"], [data-animate-modal-body], [data-animate-modal-popup], iframe[src], embed[src], object[data]';
    const roots = Array.from(document.querySelectorAll(selector)).filter(root => {
      if (!this.isGalleryNodeVisible(root)) return false;
      const label = normalize([root.getAttribute('aria-label'), root.getAttribute('title'), root.textContent].filter(Boolean).join(' '));
      const embedded = root.matches('iframe, embed, object') ? root : root.querySelector('iframe, embed, object');
      const embeddedUrl = embedded?.getAttribute('src') || embedded?.getAttribute('data') || embedded?.getAttribute('original-url') || '';
      return (filename && label.includes(filename)) || (pdf && embedded && (/^blob:/i.test(embeddedUrl) || /^application\/pdf/i.test(embedded.getAttribute('type') || '')));
    });
    return roots.filter(root => !roots.some(other => other !== root && other.contains(root)));
  }

  getAttachmentPreviewUrl(root) {
    const nodes = [root, ...root.querySelectorAll('iframe, embed, object, a[href], [original-url], [data-src], [data-url]')];
    for (const node of nodes) {
      for (const attribute of ['original-url', 'src', 'data', 'data-src', 'data-url', 'data-href', 'href']) {
        const url = node.getAttribute(attribute) || '';
        if (/^blob:/i.test(url) || /^data:application\/pdf(?:[;,]|$)/i.test(url)) return url;
      }
    }
    return '';
  }

  closeOwnedPreview(root) {
    if (!root || !document.contains(root)) return;
    const close = this.findMessageActionButton(root, [
      '[data-icon="x-viewer"]', '[data-icon*="close" i]', '[aria-label*="close" i]', '[aria-label*="关闭"]',
      '[aria-label*="fermer" i]', '[title*="close" i]'
    ]);
    if (close) close.click();
    else root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  }

  cancelAttachmentRequest(contextKey) {
    for (const [requestId, pending] of this.pendingVideoCaptureRequests || []) {
      if (pending.contextKey !== contextKey || !pending.kind) continue;
      this.pendingVideoCaptureRequests.delete(requestId);
      clearTimeout(pending.timer);
      window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'cancel-attachment-request', requestId }, location.origin);
      pending.resolve(null);
    }
  }

  async captureAttachmentForMessage(message, media) {
    try {
      const blob = await this.fetchMediaBlob(media, 15000);
      return { blob, src: media.src, filename: media.filename || '', mimeType: blob.type || media.mimeType || '' };
    } catch (error) {
      if (media.role === 'quoted') throw error;
    }
    const root = message.element;
    if (!(root instanceof Element) || !document.contains(root)) throw new Error('Attachment bubble is no longer rendered');
    const cards = this.getDownloadableAttachmentCards(root).filter(card => card.kind === media.kind);
    const normalize = value => String(value || '').normalize('NFC');
    const matching = cards.filter(card => media.filename && normalize(card.filename) === normalize(media.filename));
    let card = matching.find(item => item.attachmentKey && item.attachmentKey === media.attachmentKey) ||
      (matching.length === 1 ? matching[0] : null) ||
      matching[Number.isInteger(media.documentIndex) ? media.documentIndex : -1] ||
      cards[media.index || 0] || null;
    const contextKey = this.getPersistentMessageKey(message) + '|attachment:' + media.kind + ':' + (media.index || 0) + ':' + (++this.videoCaptureSequence);
    const previousPreviews = new Set(this.getAttachmentPreviewRoots(media));
    if (!await this.beginAttachmentCapture(contextKey, media)) throw new Error('Attachment capture bridge did not accept the request');
    let ownedPreview = null, captured = null, settled = false;
    const diagnostics = { stage: card ? 'card-click' : 'message-menu', previewFound: false, previewUrlFound: false, previewDownloadClicked: false, menuAttempted: false };
    media.captureDiagnostics = diagnostics;
    try {
      this.showExportProgress(t('exportAttachmentCaptureProgress', [media.filename || t('exportAttachment')]));
      const pending = this.requestCapturedAttachmentBlob(contextKey, media, 20000).then(value => { captured = value; settled = true; return value; });
      if (card) {
        const direct = this.findMessageActionButton(card.node, [
          '[data-testid*="download" i]', '[data-icon*="download" i]', '[aria-label*="download" i]',
          '[aria-label*="下载"]', '[aria-label*="télécharger" i]', '[title*="download" i]', '[title*="télécharger" i]'
        ]);
        (direct || card.node).click();
      }
      const boundUrls = new Set();
      for (let attempt = 0; attempt < 160 && !settled; attempt++) {
        ownedPreview ||= this.getAttachmentPreviewRoots(media).find(preview => !previousPreviews.has(preview)) || null;
        if (ownedPreview) {
          diagnostics.previewFound = true;
          diagnostics.stage = 'preview';
          const url = this.getAttachmentPreviewUrl(ownedPreview);
          if (url && !boundUrls.has(url)) {
            diagnostics.previewUrlFound = true;
            boundUrls.add(url);
            window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'bind-attachment-preview', contextKey,
              kind: media.kind, url, filename: media.filename || '' }, location.origin);
          }
          if (!diagnostics.previewDownloadClicked) {
            const download = this.findMessageActionButton(ownedPreview, [
              '[data-testid*="download" i]', '[data-icon*="download" i]', '[aria-label*="download" i]',
              '[aria-label*="下载"]', '[aria-label*="télécharger" i]', '[title*="download" i]',
              '[title*="télécharger" i]'
            ]);
            if (download) { diagnostics.previewDownloadClicked = true; download.click(); }
          }
        }
        // The bubble may no longer expose a document card after WhatsApp has
        // recycled it, but the message menu still downloads the original file.
        if (!ownedPreview && !diagnostics.menuAttempted && attempt >= 16) {
          diagnostics.menuAttempted = true;
          diagnostics.stage = 'message-menu';
          await this.triggerAttachmentDownloadFromMenu(root);
        }
        // Opening the preview/download populates WhatsApp's decrypted cache.
        // Poll it so a large PDF does not sit through the full bridge timeout.
        if (!captured?.blob && media.localFilehash && attempt > 0 && attempt % 16 === 0) {
          const cached = await this.readWhatsAppCachedMedia(media.localFilehash, media.mimeType);
          if (cached) {
            captured = { blob: cached, src: media.src, mimeType: media.mimeType, filename: media.filename || '' };
            settled = true;
            break;
          }
        }
        await this.sleep(125);
      }
      captured ||= await pending;
      if (!captured?.blob && media.localFilehash) {
        const cached = await this.readWhatsAppCachedMedia(media.localFilehash, media.mimeType);
        if (cached) captured = { blob: cached, src: media.src, mimeType: media.mimeType, filename: media.filename || '' };
      }
      if (!captured?.blob) {
        throw new Error(diagnostics.previewFound
          ? 'PDF preview opened but its original file was unavailable'
          : card ? 'Attachment download produced no captured file' : 'Attachment download control is unavailable');
      }
      await this.validateAttachmentBlob({ ...media, blob: captured.blob });
      diagnostics.stage = 'captured';
      return { ...captured, filename: media.filename || captured.filename || '' };
    } finally {
      this.cancelAttachmentRequest(contextKey);
      window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'end-attachment-capture', contextKey }, location.origin);
      if (ownedPreview) this.closeOwnedPreview(ownedPreview);
    }
  }

  async triggerAttachmentDownloadFromMenu(messageElement) {
    if (!(messageElement instanceof Element) || !document.contains(messageElement)) return false;
    await this.revealMessageActions(messageElement);
    // Page banners and other controls can also say "Download". Only an item
    // that appears after opening this message's menu belongs to it.
    const existingItems = new Set(this.findDownloadMenuItems(messageElement));
    let menuButton = this.findMessageActionButton(messageElement, [
      '[data-testid="down-context"]', '[data-icon="down-context"]', '[data-testid="msg-menu"]',
      '[data-icon="chevron-down"]', '[aria-label*="menu" i]', '[aria-label*="选项"]'
    ]);
    if (!menuButton) {
      try {
        messageElement.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true, composed: true, view: window, button: 2
        }));
      } catch (_) { /* ignore */ }
    } else {
      menuButton.click();
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      await this.sleep(100);
      const downloadItem = this.findDownloadMenuItems(messageElement).find(item => !existingItems.has(item));
      if (downloadItem) {
        downloadItem.click();
        return true;
      }
    }
    // Send Escape to the open menu only. Without a menu, WhatsApp treats Escape
    // as a request to close the whole conversation.
    const openMenu = Array.from(document.querySelectorAll('[role="menu"], [role="menuitem"]'))
      .find(node => this.isVisibleElement(node));
    openMenu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  }

  async validateAttachmentBlob(media) {
    const blob = media.blob;
    if (!(blob instanceof Blob) || !blob.size) throw new Error('Attachment response was empty');
    if (media.kind === 'file') {
      if (/^text\/html\b/i.test(blob.type || '')) throw new Error('Attachment response was a web page');
      if (/\.pdf$/i.test(media.filename || '') || /^application\/pdf\b/i.test(media.mimeType || blob.type || '')) {
        if (!(await blob.slice(0, 1024).text()).includes('%PDF-')) throw new Error('PDF response did not contain PDF bytes');
      }
    } else if (blob.size < 128) throw new Error('Attachment response was an empty placeholder');
    return blob;
  }

  findMessageActionButton(messageElement, selectors) {
    for (const selector of selectors) {
      for (const match of messageElement.querySelectorAll(selector)) {
        const button = match.closest('button, [role="button"]') || match;
        if (button && this.isVisibleElement(button)) return button;
      }
    }
    return null;
  }

  async revealMessageActions(messageElement) {
    try {
      for (const type of ['mouseenter', 'mouseover', 'pointerover']) {
        messageElement.dispatchEvent(new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window
        }));
      }
    } catch (error) {
      console.debug('Unable to reveal WhatsApp message actions:', error);
    }
    await this.sleep(180);
  }

  findDownloadMenuItem(messageElement) {
    return this.findDownloadMenuItems(messageElement)[0] || null;
  }

  findDownloadMenuItems(messageElement) {
    const downloadPattern = /download|save as|enregistrer|télécharger|descargar|guardar|baixar|salvar|herunterladen|speichern|scarica|salva|下载|另存为|保存|儲存/i;
    const candidates = Array.from(document.querySelectorAll(
      '[role="menuitem"], [role="button"], button, [data-testid*="download" i], [data-icon*="download" i], [title*="download" i], [title*="télécharger" i], [aria-label*="download" i]'
    ));

    return candidates.filter(candidate => {
      if (messageElement.contains(candidate) || !this.isVisibleElement(candidate)) return false;
      // Never press another bubble's download button or this extension's own UI.
      if (candidate.closest('.message-in, .message-out, #whatsapp-ai-fab, .ai-modal, #ai-settings-modal')) return false;
      const icon = candidate.matches('[data-icon]')
        ? candidate.getAttribute('data-icon')
        : candidate.querySelector('[data-icon]')?.getAttribute('data-icon');
      const label = [
        candidate.textContent,
        candidate.getAttribute('aria-label'),
        candidate.getAttribute('title'),
        candidate.getAttribute('data-testid')
      ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
      return /download/i.test(icon || '') || downloadPattern.test(label);
    });
  }

  async triggerVideoDownload(messageElement, viewerToolbar = null) {
    if (!(messageElement instanceof Element) || !document.contains(messageElement)) return false;
    const videoSelector = '[data-testid="video-content"], [data-testid="msg-video"], [data-testid="media-play"], video';
    const videoContainer = messageElement.matches(videoSelector) ? messageElement : messageElement.querySelector(videoSelector);
    if (!videoContainer) return false;

    // Some undownloaded videos expose a direct download icon inside the bubble.
    // This action loads the media without invoking the central play control.
    const directDownload = this.findMessageActionButton(messageElement, [
      '[data-testid*="download" i]',
      '[data-icon="download"]',
      '[data-icon="ic-download"]'
    ]);
    if (directDownload && !directDownload.closest('[data-testid="media-play"]')) {
      directDownload.click();
      return true;
    }

    if (viewerToolbar) {
      const toolbarDownload = this.findMessageActionButton(viewerToolbar, [
        '[data-testid*="download" i]', '[data-icon="download"]', '[data-icon="ic-download"]',
        '[aria-label*="download" i]', '[aria-label*="下载"]'
      ]);
      if (toolbarDownload) { toolbarDownload.click(); return true; }
    }
    await this.revealMessageActions(messageElement);
    const menuButton = this.findMessageActionButton(messageElement, [
      '[data-testid="down-context"]',
      '[data-icon="down-context"]',
      '[data-testid="msg-menu"]',
      '[data-icon="chevron-down"]'
    ]);
    if (!menuButton) return false;

    menuButton.click();
    for (let attempt = 0; attempt < 12; attempt++) {
      await this.sleep(100);
      const downloadItem = this.findDownloadMenuItem(messageElement);
      if (!downloadItem) continue;
      downloadItem.click();
      return true;
    }
    return false;
  }

  async materializeVideoStream(messageElement, contextKey, knownUrls = []) {
    if (!(messageElement instanceof Element) || !document.contains(messageElement)) return null;
    const playSelector = '[data-testid="media-play"], [data-testid="video-content"] video, [data-testid="msg-video"] video, video';
    const playControl = messageElement.matches(playSelector) ? messageElement : messageElement.querySelector(playSelector);
    if (!playControl) return null;

    const previousSources = new Set(Array.from(messageElement.querySelectorAll('video'))
      .map(video => video.currentSrc || video.src)
      .filter(Boolean));

    // Start listening before the click. WhatsApp may create and revoke the
    // decrypted Blob before the <video> source becomes observable to the
    // isolated content script.
    const hookCapture = this.requestCapturedVideoBlob(contextKey, knownUrls, 15000);

    // Target only the central media-play glyph. Clicking video-content itself
    // can hit the picture-in-picture control or a surrounding navigation area.
    playControl.click();

    const streamCapture = (async () => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < 10000) {
        await this.sleep(100);
        const candidates = Array.from(messageElement.querySelectorAll('video'));
        const video = candidates.find(candidate => {
          const source = candidate.currentSrc || candidate.src;
          return source && !previousSources.has(source);
        }) || (candidates.length === 1 ? candidates[0] : null);
        const source = video?.currentSrc || video?.src || '';
        if (!video || !source) continue;

        // WhatsApp starts inline playback as soon as the stream is materialized.
        // Stop it immediately; the same-origin stream remains fetchable for ZIP.
        try {
          video.muted = true;
          video.pause();
        } catch (error) {
          console.debug('Unable to pause the materialized WhatsApp video:', error);
        }

        try {
          const blob = await this.fetchMediaBlob({ kind: 'video', src: source }, 20000);
          return { blob, src: source, mimeType: blob.type || 'video/mp4' };
        } catch (error) {
          console.warn('Unable to fetch the materialized WhatsApp video stream:', error);
          return null;
        }
      }
      return null;
    })();

    const requireCapture = promise => promise.then(captured => {
      if (!captured?.blob) throw new Error('Video capture channel returned no Blob');
      return captured;
    });
    try {
      return await Promise.any([requireCapture(hookCapture), requireCapture(streamCapture)]);
    } catch (error) {
      console.warn('WhatsApp video was unavailable through both capture channels:', error);
      return null;
    }
  }

  async captureVideoForMessage(message, knownMedia = [], videoIndex = 0, captureRoot = message?.element) {
    const candidates = knownMedia.filter(media => media.kind === 'video' &&
      (media.index === undefined || media.index === videoIndex));
    const primary = candidates[0] || {};
    // A supplied gallery Blob belongs to this exact item, even if a former
    // preview used the same message-local video index.
    if (primary.blob instanceof Blob) return this.retainCapturedVideo(message, primary, videoIndex, primary);
    const cacheKey = this.getVideoCacheKey(message, videoIndex, primary);
    const cachedVideo = this.videoBlobCache.get(cacheKey);
    if (cachedVideo) return cachedVideo;

    const persistentVideos = (await this.getPersistentMediaForMessage(message))
      .filter(record => record.kind === 'video' && record.role === 'attachment');
    const wantedIdentity = this.getPersistentMediaIdentity(primary, videoIndex);
    const persistentVideo = persistentVideos.find(record =>
      this.getPersistentMediaIdentity({ ...record, src: record.source || '' }, record.index) === wantedIdentity
    ) || (!primary.stableAttachmentId && !primary.src
      ? persistentVideos.find(record => record.index === videoIndex) : null);
    if (persistentVideo?.blob) {
      const restored = {
        blob: persistentVideo.blob,
        src: persistentVideo.source || '',
        mimeType: persistentVideo.mimeType || persistentVideo.blob.type || 'video/mp4'
      };
      this.videoBlobCache.set(cacheKey, restored);
      return restored;
    }

    const contextKey = cacheKey;
    const knownUrls = candidates.map(media => media.src).filter(Boolean);
    for (const media of candidates) {
      if (media.blob instanceof Blob) return this.retainCapturedVideo(message, media, videoIndex, media);
      if (!media.src || String(media.src).startsWith('persistent:')) continue;
      try {
        const blob = await this.fetchMediaBlob(media, 8000);
        if (blob) return this.retainCapturedVideo(message, { blob, src: media.src, mimeType: blob.type }, videoIndex, media);
      } catch (error) {
        console.debug('Visible WhatsApp video source was not directly fetchable; trying capture fallback:', error);
      }
    }

    const retained = await this.requestCapturedVideoBlob(contextKey, knownUrls, 400);
    if (retained) return this.retainCapturedVideo(message, retained, videoIndex, primary);

    const requestedRoot = captureRoot instanceof Element && document.contains(captureRoot) ? captureRoot : message.element;
    const galleryActive = requestedRoot !== message.element ? this.getActiveGalleryMedia(requestedRoot) : null;
    const messageElement = galleryActive?.kind === 'video'
      ? galleryActive.node.closest('[data-testid="video-content"], [data-testid="msg-video"]') || galleryActive.node
      : requestedRoot;
    const viewerToolbar = galleryActive ? requestedRoot : null;
    const videoSelector = '[data-testid="video-content"], [data-testid="msg-video"], [data-testid="media-play"], video';
    const hasVideo = messageElement instanceof Element && document.contains(messageElement) &&
      (messageElement.matches(videoSelector) || messageElement.querySelector(videoSelector));
    if (!hasVideo) return null;

    window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'begin-video-capture', contextKey }, location.origin);
    try {
      const triggered = await this.triggerVideoDownload(messageElement, viewerToolbar);
      let captured = triggered ? await this.requestCapturedVideoBlob(contextKey, knownUrls, 8000) : null;
      if (!captured) captured = await this.materializeVideoStream(messageElement, contextKey, knownUrls);
      if (!captured) captured = await this.requestCapturedVideoBlob(contextKey, knownUrls, 1500);
      return this.retainCapturedVideo(message, captured, videoIndex, primary);
    } finally {
      window.postMessage({ source: MEDIA_CONTENT_SOURCE, type: 'end-video-capture', contextKey }, location.origin);
    }
  }


  getVideoContainers(root) {
    if (!(root instanceof Element)) return [];
    const selector = '[data-testid="video-content"], [data-testid="msg-video"], [data-testid="media-play"], video';
    const nodes = root.matches(selector) ? [root] : Array.from(root.querySelectorAll(selector));
    return nodes.filter(node => !node.closest('[data-testid*="quoted" i]') && !nodes.some(other => other !== node && other.contains(node)));
  }

  mergeAlbumMediaItems(base, gallery = [], manifest = null) {
    const summary = gallery.albumSummary;
    const authoritativeGallery = summary && summary.observed === summary.expected;
    const storedAlbum = base.filter(item => item.isAlbumItem);
    const authoritativeCache = !gallery.length && manifest?.complete && !manifest.skipped && storedAlbum.length >= manifest.expected;
    const remaining = base.filter(item => {
      if (item.role !== 'attachment' || !['image', 'video'].includes(item.kind)) return true;
      if (authoritativeGallery) return false;
      return !authoritativeCache || item.isAlbumItem;
    });
    const seen = new Set();
    return [...gallery, ...remaining].filter(item => {
      const identity = this.getMediaScopedIdentity(item, item.index);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  }

  async getExportMediaItems(message, localMedia = undefined) {
    const persistentByIdentity = new Map();
    for (const record of await this.getPersistentMediaForMessage(message)) {
      const media = {
        kind: record.kind,
        src: record.source || `persistent:${record.key}`,
        blob: record.blob,
        mimeType: record.mimeType,
        filename: record.filename || '',
        role: record.role || 'attachment',
        index: Number.isInteger(record.index) ? record.index : 0,
        attachmentKey: record.attachmentKey || '',
        stableAttachmentId: record.stableAttachmentId || '',
        renditionGroupId: record.renditionGroupId || '',
        isAlbumItem: Boolean(record.isAlbumItem),
        albumPosition: record.albumPosition,
        isVideoPoster: Boolean(record.isVideoPoster),
        persistentKey: record.key,
        updatedAt: record.updatedAt || 0
      };
      const identity = this.getMediaScopedIdentity(media, media.index);
      const previous = persistentByIdentity.get(identity);
      if (!previous || media.updatedAt >= previous.updatedAt) persistentByIdentity.set(identity, media);
    }
    const persistent = Array.from(persistentByIdentity.values());
    const local = localMedia === undefined
      ? await this.getWhatsAppLocalMedia(message).catch(() => null)
      : localMedia;
    if (local?.authoritative) {
      // Local metadata knows the real attachment kind; a PDF card's page
      // preview must not leave mediaHint stuck on "image".
      if (local.mediaHint) message.mediaHint = local.mediaHint;
      const liveMedia = this.getLiveMediaItems(message);
      if (local.kind === 'file' && local.items[0] && !local.items[0].filename) {
        const liveFile = liveMedia.find(media => media.role === 'attachment' && media.kind === 'file' && media.filename);
        if (liveFile) {
          local.items[0].filename = liveFile.filename;
          local.items[0].mimeType = local.items[0].mimeType || liveFile.mimeType;
        }
      }
      // Quoted previews belong to a different message and are not described
      // by this message's WhatsApp metadata, so they remain authoritative from
      // the DOM/persistent cache.
      const quoted = [
        ...persistent.filter(media => media.role === 'quoted'),
        ...liveMedia.filter(media => media.role === 'quoted')
      ];
      const seen = new Set();
      return [...local.items, ...quoted].filter(media => {
        const identity = this.getMediaScopedIdentity(media, media.index);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
    }
    const persistentIdentities = new Set(persistent.map(media =>
      this.getMediaScopedIdentity(media, media.index)
    ));
    const live = this.getLiveMediaItems(message).filter(media =>
      !persistentIdentities.has(this.getMediaScopedIdentity(media, media.index))
    );
    return this.mergeAlbumMediaItems([...persistent, ...live], [], message.albumManifest);
  }

  findAlbumMoreTile(messageElement) {
    const tiles = this.getAlbumMediaTiles(messageElement);
    const candidates = Array.from(messageElement.querySelectorAll('*')).filter(node => {
      if (!/^\+\s*\d+$/.test(String(node.textContent || '').trim())) return false;
      if (Array.from(node.children || []).some(child => /^\+\s*\d+$/.test(String(child.textContent || '').trim()))) return false;
      if (node.closest('[data-testid*="quoted" i], [data-testid*="reaction" i], [data-testid*="sender" i], [data-testid*="author" i], [aria-label*="reaction" i]')) return false;
      for (let parent = node; parent && parent !== messageElement; parent = parent.parentElement) {
        if (tiles.some(tile => parent === tile || parent.contains(tile))) return true;
      }
      return false;
    });
    // Keep the exact overlay node. An actionable ancestor may also contain the
    // sender's +1 phone prefix, which is never the number of hidden attachments.
    return candidates.sort((a, b) => Number(b.textContent.replace(/\D/g, '')) - Number(a.textContent.replace(/\D/g, '')))[0] || null;
  }

  getAlbumExpectedCount(messageElement, moreTile) {
    const badge = /^\+\s*(\d+)$/.exec(String(moreTile?.textContent || '').trim());
    const extra = Number(badge?.[1] || 0);
    const visible = Math.max(4, this.getAlbumMediaTiles(messageElement).length);
    return Math.min(100, Math.max(visible + extra, extra + 1));
  }

  isGalleryNodeVisible(node) {
    if (!(node instanceof Element) || node.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
    const style = getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0 &&
      rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
      rect.top < (window.innerHeight || 10000) && rect.left < (window.innerWidth || 10000);
  }

  findMediaGalleryViewer() {
    const selectors = '[data-testid="media-viewer"], [data-testid*="media-viewer" i], [data-animate-modal-body="true"], [data-animate-modal-popup="true"], [role="dialog"], [aria-modal="true"]';
    const candidates = Array.from(document.querySelectorAll(selectors)).filter(node =>
      this.isGalleryNodeVisible(node) && node.querySelector('img, video, [data-testid="video-content"], [data-testid="msg-video"]'));
    const semantic = candidates.reverse().find(node => this.getActiveGalleryMedia(node));
    if (semantic) return semantic;
    // Recent WhatsApp builds can render a full-screen media portal without
    // role=dialog or stable test ids. Recognize its controls and central stage.
    const controls = document.querySelectorAll('[data-icon="x-viewer"], [data-icon*="media-viewer" i], [data-icon="chevron-left"], [data-icon="chevron-right"], [aria-label*="close" i], [aria-label*="关闭"]');
    for (const control of controls) {
      if (!this.isGalleryNodeVisible(control.closest('button, [role="button"]') || control)) continue;
      for (let node = control.parentElement, depth = 0; node && node !== document.body && depth < 9; node = node.parentElement, depth++) {
        if (node.id === 'app' || node.id === 'main' || node.querySelector('[data-testid="conversation-panel-body"], #main')) break;
        if (!this.isGalleryNodeVisible(node) || !this.getActiveGalleryMedia(node)) continue;
        const hasClose = node.querySelector('[data-icon="x-viewer"], [data-icon*="close" i], [aria-label*="close" i], [aria-label*="关闭"]');
        const hasAction = node.querySelector('[data-icon*="download" i], [data-icon="chevron-left"], [data-icon="chevron-right"]');
        if (hasClose && hasAction) return node;
      }
    }
    return null;
  }

  async openAlbumViewer(root, tiles, badge) {
    const photo = tiles.find(tile => !tile.matches('video, [data-testid="video-content"], [data-testid="msg-video"]') && !tile.querySelector('video, [data-testid="media-play"]'));
    const targets = [];
    if (photo) {
      const image = photo.matches('img') ? photo : photo.querySelector('img');
      if (image) targets.push({ node: image, offset: tiles.indexOf(photo), kind: 'photo-image' });
      targets.push({ node: photo, offset: tiles.indexOf(photo), kind: 'photo-tile' });
    }
    targets.push({ node: badge, offset: Math.min(3, Math.max(0, tiles.length - 1)), kind: 'album-overlay' });
    const attempts = [];
    const seen = new Set();
    for (const target of targets) {
      if (seen.has(target.node) || !document.contains(root)) continue;
      seen.add(target.node);
      target.node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      target.node.click();
      attempts.push(target.kind);
      for (let attempt = 0; attempt < 40; attempt++) {
        await this.sleep(100);
        const viewer = this.findMediaGalleryViewer();
        if (viewer) return { viewer, initialOffset: target.offset, attempts };
      }
    }
    return { viewer: null, initialOffset: 0, attempts };
  }

  getActiveGalleryMedia(viewer) {
    if (!viewer) return null;
    const candidates = Array.from(viewer.querySelectorAll('img, video, [data-testid="video-content"], [data-testid="msg-video"]')).filter(node => {
      if (!this.isGalleryNodeVisible(node)) return false;
      if (node.closest('[data-testid*="thumbnail" i], [data-testid*="filmstrip" i], [data-testid*="thumb-strip" i]')) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 120 && rect.height > 120;
    }).sort((a, b) => {
      const left = a.getBoundingClientRect(), right = b.getBoundingClientRect();
      return right.width * right.height - left.width * left.height;
    });
    const node = candidates[0];
    if (!node) return null;
    const container = node.closest('[data-testid="video-content"], [data-testid="msg-video"]');
    const isVideo = node.tagName?.toLowerCase() === 'video' || Boolean(container);
    const mediaNode = isVideo ? (container || node).querySelector('video') || node : node;
    const identityNode = mediaNode.closest('[data-media-id], [data-attachment-id]') || container || mediaNode;
    return { kind: isVideo ? 'video' : 'image', node: mediaNode,
      src: mediaNode.currentSrc || mediaNode.src || mediaNode.getAttribute('src') || '',
      mimeType: mediaNode.getAttribute('type') || '',
      filename: identityNode.getAttribute('data-filename') || mediaNode.getAttribute('alt') || '',
      stableAttachmentId: identityNode.getAttribute('data-media-id') || identityNode.getAttribute('data-attachment-id') || '' };
  }

  getGalleryPosition(viewer) {
    const text = String(viewer?.innerText || viewer?.textContent || '').replace(/\s+/g, ' ');
    const match = text.match(/\b(\d{1,3})\s*(?:\/|of)\s*(\d{1,3})\b/i);
    return match ? { current: Number(match[1]), total: Number(match[2]) } : null;
  }

  normalizeGalleryMediaPositions(items, positions, total) {
    const complete = Number.isInteger(total) && total > 0 && positions?.size === total &&
      Array.from({ length: total }, (_, index) => positions.has(index)).every(Boolean);
    return Array.from(items || []).map(item => {
      const { galleryPosition, ...media } = item;
      if (!complete || !Number.isInteger(galleryPosition)) return { ...media, renditionGroupId: '' };
      const index = Array.from(positions.entries()).filter(([position, kind]) => position < galleryPosition && kind === media.kind).length;
      return { ...media, index, albumPosition: galleryPosition, isAlbumItem: true,
        attachmentKey: 'album:' + media.kind + ':' + index,
        stableAttachmentId: media.stableAttachmentId || 'album:position:' + galleryPosition,
        renditionGroupId: media.kind + ':index:' + index };
    });
  }

  findGalleryNavigationButton(viewer, direction) {
    const iconPattern = direction === 'next' ? /^(?:chevron-right|media-next|arrow-right|next)$/i : /^(?:chevron-left|media-prev|arrow-left|previous)$/i;
    const labelPattern = direction === 'next' ? /next|forward|下一|后一个|向右/i : /previous|prev|上一|前一个|向左/i;
    const nodes = Array.from(viewer.querySelectorAll('button, [role="button"], [aria-label], [data-icon], [data-testid]'));
    for (const node of nodes) {
      const label = [node.getAttribute('aria-label'), node.getAttribute('title'), node.getAttribute('data-testid')].filter(Boolean).join(' ');
      if (!iconPattern.test(node.getAttribute('data-icon') || '') && !labelPattern.test(label)) continue;
      const button = node.closest('button, [role="button"], [tabindex]') || node;
      if (this.isGalleryNodeVisible(button) && button.getAttribute('aria-disabled') !== 'true' && !button.disabled) return button;
    }
    return null;
  }

  async moveMediaGallery(viewer, direction) {
    const before = this.getActiveGalleryMedia(viewer);
    const beforePosition = this.getGalleryPosition(viewer)?.current;
    const mediaKey = media => media ? media.kind + '|' + media.src + '|' + media.stableAttachmentId : '';
    const beforeKey = mediaKey(before);
    const button = this.findGalleryNavigationButton(viewer, direction);
    if (button) button.click();
    else {
      viewer.focus?.({ preventScroll: true });
      const target = document.activeElement && viewer.contains(document.activeElement) ? document.activeElement : viewer;
      target.dispatchEvent(new KeyboardEvent('keydown', { key: direction === 'next' ? 'ArrowRight' : 'ArrowLeft', bubbles: true }));
    }
    let lastKey = '', stableSamples = 0;
    for (let attempt = 0; attempt < 60; attempt++) {
      await this.sleep(100);
      const nextViewer = this.findMediaGalleryViewer() || viewer;
      const media = this.getActiveGalleryMedia(nextViewer);
      const position = this.getGalleryPosition(nextViewer)?.current;
      const key = mediaKey(media);
      const moved = Number.isInteger(beforePosition)
        ? position === beforePosition + (direction === 'next' ? 1 : -1)
        : key && key !== beforeKey;
      const itemChanged = key !== beforeKey || (media?.node && media.node !== before?.node);
      const loaded = itemChanged && media && (media.kind === 'video' || (media.src && media.node?.complete !== false));
      const state = position + '|' + key;
      if (moved && loaded && state === lastKey) stableSamples++; else stableSamples = 0;
      lastKey = state;
      if (stableSamples >= 2) return { moved: true, viewer: nextViewer };
      if (!moved && (button?.disabled || button?.getAttribute('aria-disabled') === 'true')) break;
    }
    return { moved: false, viewer: this.findMediaGalleryViewer() || viewer };
  }

  getAlbumMediaTiles(element) {
    const markers = Array.from(element.querySelectorAll('[data-testid="image-thumb"], [data-testid="video-content"], [data-testid="msg-video"], img, video, [style*="background-image"]'))
      .filter(node => !node.closest('[data-testid*="quoted" i], [data-testid*="document" i], [data-testid*="sender" i], [data-testid*="emoji" i], [data-emoji], [data-plain-text]') &&
        !/avatar|profile|contact.photo/i.test([node.getAttribute('alt'), node.getAttribute('data-testid')].join(' ')));
    return markers.filter(node => !markers.some(other => other !== node && other.contains(node)));
  }

  async captureExpandedAlbumMedia(message, { includeVideos = true } = {}) {
    const root = message?.element;
    const items = [];
    if (!(root instanceof Element) || !document.contains(root)) return items;
    const moreTile = this.findAlbumMoreTile(root);
    if (!moreTile) return items;
    // Viewer totals may span the entire chat. Only the bubble defines this group.
    const expected = this.getAlbumExpectedCount(root, moreTile);
    const tiles = this.getAlbumMediaTiles(root);
    let viewer = null, observed = 0, skipped = 0, reason = '';
    const positions = new Map();
    const originalFocus = document.activeElement;
    const opened = await this.openAlbumViewer(root, tiles, moreTile);
    viewer = opened.viewer;
    const initialOffset = opened.initialOffset;
    if (!viewer) {
      items.albumSummary = { expected, observed: 0, captured: 0, complete: false, reason: 'viewer-unavailable', badgeText: moreTile.textContent.trim(), openingAttempts: opened.attempts };
      message.albumManifest = { ...items.albumSummary, items: [] };
      const cached = Array.from(this.messageCache?.values() || []).find(candidate => candidate === message || this.areSameMessage(candidate, message));
      if (cached && cached !== message) cached.albumManifest = message.albumManifest;
      this.scheduleCacheSave?.();
      return items;
    }
    let rewindIncomplete = false;
    try {
      for (let step = 0; step < initialOffset; step++) {
        const moved = await this.moveMediaGallery(viewer, 'previous');
        viewer = moved.viewer;
        if (!moved.moved) {
          // The clicked tile may already be the first item the viewer exposes.
          // Keep whatever is reachable and walk forward instead of discarding
          // the whole album (the old behaviour returned zero attachments).
          rewindIncomplete = true;
          break;
        }
      }
      const start = this.getGalleryPosition(viewer)?.current;
      const kindIndexes = new Map();
      const seenKeys = new Set();
      for (let offset = 0; offset < expected && !reason; offset++) {
        if (this.historySync?.active && this.historySync.cancelled) { reason = 'cancelled'; break; }
        const position = this.getGalleryPosition(viewer);
        if (Number.isInteger(start) && position && position.current !== start + offset) { reason = 'position-mismatch'; break; }
        const active = this.getActiveGalleryMedia(viewer);
        if (!active) { reason = 'active-media-unavailable'; break; }
        // Album children carry their own message ids, so comparing the viewer
        // owner with the album's parent id would reject every real member.
        // A repeated medium means the viewer wrapped around or ran past the
        // album; stop there rather than leaking a neighbouring message's media.
        const activeKey = active.kind + '|' + active.src + '|' + active.stableAttachmentId;
        if (active.src && seenKeys.has(activeKey)) { reason = 'album-end'; break; }
        seenKeys.add(activeKey);
        const index = kindIndexes.get(active.kind) || 0;
        kindIndexes.set(active.kind, index + 1);
        positions.set(offset, active.kind);
        observed++;
        const item = { ...active, node: undefined, role: 'attachment', index, galleryPosition: offset, albumPosition: offset, isAlbumItem: true,
          stableAttachmentId: active.stableAttachmentId || 'album:position:' + offset,
          src: active.src || 'gallery:position:' + offset, attachmentKey: 'album:' + active.kind + ':' + index };
        if (active.kind === 'video' && !includeVideos) skipped++;
        else {
          try {
            if (active.kind === 'video') {
              const captured = await this.captureVideoForMessage(message, [item], index, viewer);
              if (!captured?.blob) throw new Error('Gallery video was unavailable');
              Object.assign(item, captured);
            } else item.blob = await this.fetchMediaBlob(item, 15000);
            item.mimeType = item.blob.type || item.mimeType;
          } catch (error) { item.captureError = String(error.message || error); }
          items.push(item);
        }
        if (offset + 1 >= expected) break;
        const moved = await this.moveMediaGallery(viewer, 'next');
        viewer = moved.viewer;
        if (!moved.moved) { reason = 'navigation-incomplete'; break; }
      }
    } finally {
      const closeButton = Array.from(viewer.querySelectorAll('button, [role="button"], [aria-label], [data-icon], [data-testid]')).find(node => {
        const label = [node.getAttribute('aria-label'), node.getAttribute('title'), node.getAttribute('data-testid'), node.getAttribute('data-icon')].filter(Boolean).join(' ');
        return /close|dismiss|x-viewer|关闭/i.test(label) && this.isGalleryNodeVisible(node) && !node.disabled;
      });
      if (closeButton) (closeButton.closest('button, [role="button"]') || closeButton).click();
      else viewer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      if (originalFocus?.isConnected) originalFocus.focus?.({ preventScroll: true });
    }
    if (rewindIncomplete && observed < expected && !reason) reason = 'album-start-unavailable';
    const normalized = this.normalizeGalleryMediaPositions(items, positions, expected);
    const captured = normalized.filter(item => item.blob?.size > 0).length;
    normalized.albumSummary = { expected, observed, captured, skipped,
      complete: !reason && observed === expected && captured + skipped === expected, reason, badgeText: moreTile.textContent.trim(), openingAttempts: opened.attempts };
    for (const item of normalized) if (item.blob) await this.persistMediaAsset(message, item, item.blob, item);
    message.albumManifest = { ...normalized.albumSummary, items: normalized.map(({ blob, ...item }) => item) };
    const cached = Array.from(this.messageCache?.values() || []).find(candidate => candidate === message || this.areSameMessage(candidate, message));
    if (cached && cached !== message) cached.albumManifest = message.albumManifest;
    this.scheduleCacheSave?.();
    return normalized;
  }

  async collectMediaAssets(messages, options = {}) {
    const includeVideos = typeof options === 'boolean' ? options : options.includeVideos !== false;
    const includeOther = typeof options !== 'object' || options.includeOther !== false;
    const assets = [], mediaByMessage = new Map(), unavailableImagesByMessage = new Map(), albumStatusByMessage = new Map();
    let assetIndex = 0, unavailableVideos = 0, unavailableAttachments = 0, incompleteAlbums = 0;
    for (const message of messages) {
      const messageId = this.createMessageId(message);
      let gallery = [];
      message.exportFailures = [];
      const local = await this.getWhatsAppLocalMedia(message).catch(() => null);
      if (local?.kind === 'album') {
        // WhatsApp's own association table lists every album member, including
        // the hidden ones the "+N" overlay never renders. Do not disturb the
        // chat with the gallery viewer when that authoritative list is present.
        local.albumSummary.skipped = includeVideos ? 0 : local.items.filter(item => item.kind === 'video').length;
        message.albumManifest = {
          ...local.albumSummary,
          items: local.items.map(({ blob, ...item }) => item)
        };
      } else if (!local?.authoritative) {
        try { gallery = await this.captureExpandedAlbumMedia(message, { includeVideos }); }
        catch (error) {
          message.exportFailures.push({ stage: 'album-expansion', reason: String(error.message || error) });
          console.warn('Unable to expand WhatsApp media album:', error);
        }
      }
      const base = await this.getExportMediaItems(message, local);
      const mediaItems = this.mergeAlbumMediaItems(base, gallery, message.albumManifest);
      message.exportMedia = mediaItems.map(({ blob, node, persistentKey, ...media }) => media);
      const fetched = [];
      for (const media of mediaItems) {
        const kind = media.kind || inferAttachmentKind(media);
        if (!['image', 'video', 'audio', 'file'].includes(kind) || (kind === 'video' && !includeVideos) ||
          (!includeOther && ['audio', 'file'].includes(kind))) continue;
        try {
          let captured;
          if (kind === 'video') {
            if (media.role !== 'attachment') continue;
            if (media.localFilehash && !media.blob) {
              // A metadata-only album member normally comes straight from
              // WhatsApp's decrypted cache. If that entry was evicted, opening
              // the matching bubble video may repopulate it; accept the result
              // only when its byte size proves it is the same attachment.
              let cachedBlob = null;
              try { cachedBlob = await this.fetchMediaBlob(media, 20000); } catch (_) { /* fall through */ }
              if (!cachedBlob && media.localSize) {
                const roots = this.getVideoContainers(message.element);
                const root = roots[media.index || 0];
                if (root) {
                  try {
                    const candidate = await this.captureVideoForMessage(message, [media], media.index || 0, root);
                    if (candidate?.blob?.size === media.localSize) cachedBlob = candidate.blob;
                  } catch (_) { /* report the original cache failure below */ }
                }
              }
              if (!cachedBlob) throw new Error('WhatsApp media cache entry is unavailable');
              captured = { blob: cachedBlob, src: media.src };
            } else {
              const roots = this.getVideoContainers(message.element);
              const root = media.isAlbumItem ? null : roots[media.index || 0];
              // An already captured gallery Blob is authoritative; never restore
              // another cached video merely because it occupies the same index.
              captured = media.blob ? media : await this.captureVideoForMessage(message, [media], media.index || 0, root || message.element);
            }
          } else if (kind === 'file' || kind === 'audio') captured = await this.captureAttachmentForMessage(message, { ...media, kind });
          else if (kind === 'image') {
            try {
              captured = { blob: await this.fetchMediaBlob(media, 20000), src: media.src };
            } catch (error) {
              // An expired signed URL can still fall back to the rendered
              // bubble for a single image; album tiles are ambiguous by index.
              if (media.isAlbumItem || !media.localFilehash) throw error;
              const live = this.getLiveMediaItems(message).find(item =>
                item.role === 'attachment' && item.kind === 'image' && item.index === (media.index || 0)
              );
              if (!live) throw error;
              captured = { blob: await this.fetchMediaBlob(live, 20000), src: live.src };
            }
          } else captured = { blob: await this.fetchMediaBlob(media, 20000), src: media.src };
          const blob = captured?.blob;
          await this.validateAttachmentBlob({ ...media, kind, blob });
          const mimeType = blob.type || captured.mimeType || media.mimeType || '';
          const filename = media.filename || captured.filename || '';
          if (!media.persistentKey) await this.persistMediaAsset(message, { ...media, kind, mimeType, filename }, blob, media);
          fetched.push({ ...media, blob, kind, mimeType, filename, source: captured.src || media.src });
        } catch (error) {
          if (kind === 'video') unavailableVideos++;
          else {
            unavailableAttachments++;
            if (kind === 'image') unavailableImagesByMessage.set(messageId, (unavailableImagesByMessage.get(messageId) || 0) + 1);
          }
          message.exportFailures.push({ kind, filename: media.filename || '', index: media.index,
            stage: media.captureDiagnostics?.stage || (media.isAlbumItem ? 'album-item' : 'attachment-fetch'),
            reason: String(error.message || error), capture: media.captureDiagnostics || null });
          console.warn('Unable to export attachment:', media.filename || media.src, error);
        }
      }
      const messageAssets = chooseBestAttachmentRenditions(fetched).map(asset => {
        const prefix = String(++assetIndex).padStart(4, '0');
        const filename = asset.kind === 'file' || asset.kind === 'audio'
          ? prefix + '-' + safeAttachmentFilename(asset.filename, 'attachment-' + prefix, asset.mimeType)
          : prefix + '-' + (asset.isVideoPoster ? 'video-poster' : asset.kind) + '.' + this.getMediaExtension(asset.mimeType, asset.kind, asset.filename);
        return { ...asset, filename };
      });
      const summary = gallery.albumSummary || message.albumManifest;
      if (summary?.expected) {
        const savedItems = new Set(messageAssets.filter(asset => asset.role === 'attachment' && ['image', 'video'].includes(asset.kind) && !asset.isVideoPoster)
          .map(asset => asset.kind + ':' + asset.index));
        const saved = savedItems.size;
        const complete = summary.observed >= summary.expected && saved + (includeVideos ? 0 : summary.skipped || 0) >= summary.expected;
        const status = { expected: summary.expected, observed: summary.observed || 0, saved, complete,
          reason: complete ? '' : summary.reason || 'attachment-capture-incomplete',
          badgeText: summary.badgeText || '', openingAttempts: summary.openingAttempts || [] };
        albumStatusByMessage.set(messageId, status);
        if (!complete) incompleteAlbums++;
      }
      assets.push(...messageAssets);
      mediaByMessage.set(messageId, messageAssets);
    }
    return { assets, mediaByMessage, unavailableVideos, unavailableAttachments, unavailableImagesByMessage, albumStatusByMessage, incompleteAlbums };
  }

  escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    })[character]);
  }

  createConversationHtml(messages, mediaByMessage, range = null, { unavailableImagesByMessage = new Map(), albumStatusByMessage = new Map(), title: chatTitle = this.getConversationTitle() } = {}) {
    const title = chatTitle || 'WhatsApp Conversation';
    const coverage = this.getMessageCoverage(messages);
    const rangeSummary = range
      ? '<section class="export-range-summary"><div><strong>' + this.escapeHtml(t('exportSelectedRange')) +
        ':</strong> ' + this.escapeHtml(range.startDate) + ' → ' + this.escapeHtml(range.endDate) +
        '</div><div><strong>' + this.escapeHtml(t('exportActualCoverage')) + ':</strong> ' +
        this.escapeHtml(coverage?.first.timestamp || t('historyDateUnknown')) + ' → ' +
        this.escapeHtml(coverage?.last.timestamp || t('historyDateUnknown')) + '</div></section>'
      : '';
    const messageHtml = rangeSummary + messages.map(message => {
      const messageId = this.createMessageId(message);
      const assets = mediaByMessage.get(messageId) || [];
      const getAssetSource = asset => asset.dataUrl || ('media/' + encodeURIComponent(asset.filename));
      const renderMediaGroup = (role, videoExpected) => {
        const group = assets.filter(asset => asset.role === role);
        const videos = group.filter(asset => asset.kind === 'video');
        const posters = group.filter(asset => asset.kind === 'image' && asset.isVideoPoster)
          .sort((a, b) => b.blob.size - a.blob.size);
        const images = group.filter(asset => asset.kind === 'image' && !asset.isVideoPoster);
        const poster = posters[0];
        const videoNotice = this.escapeHtml(t('exportVideoUnavailable'));
        const videoHtml = videos.map(asset => {
          const matchingPoster = posters.find(item => item.attachmentKey && item.attachmentKey === asset.attachmentKey) || poster;
          const posterAttribute = matchingPoster ? ' poster="' + getAssetSource(matchingPoster) + '"' : '';
          return '<video controls preload="metadata"' + posterAttribute + ' src="' + getAssetSource(asset) + '"></video>';
        }).join('');
        const imageHtml = images.map(asset =>
          '<img src="' + getAssetSource(asset) + '" alt="' + this.escapeHtml(t('exportImageAlt')) + '">'
        ).join('');

        const describedVideos = (message.exportMedia || message.media || []).filter(item =>
          (item.role || 'attachment') === role && item.kind === 'video').length;
        const missingVideos = Math.max(0, describedVideos - videos.length);
        if (videoHtml) return videoHtml + (missingVideos ? '<div class="media-warning">' + videoNotice + '</div>' : '') + imageHtml;
        if (videoExpected && poster) {
          return '<figure class="video-unavailable"><img src="' + getAssetSource(poster) + '" alt="' +
            this.escapeHtml(t('exportVideoPosterAlt')) + '"><figcaption>' + videoNotice + '</figcaption></figure>' + imageHtml;
        }
        if (videoExpected) return '<div class="media-warning">' + videoNotice + '</div>' + imageHtml;
        return posters.map(asset => '<img src="' + getAssetSource(asset) + '" alt="' +
          this.escapeHtml(t('exportImageAlt')) + '">').join('') + imageHtml;
      };
      const renderOtherAttachments = role => {
        const descriptors = (message.exportMedia || message.media || []).filter(media =>
          media.role === role && ['audio', 'file'].includes(media.kind || inferAttachmentKind({
            mimeType: media.mimeType, filename: media.filename, src: media.src
          }))
        );
        const available = assets.filter(asset => asset.role === role && ['audio', 'file'].includes(asset.kind));
        const used = new Set();
        return descriptors.map(descriptor => {
          const kind = descriptor.kind || inferAttachmentKind({
            mimeType: descriptor.mimeType, filename: descriptor.filename, src: descriptor.src
          });
          const asset = available.find(candidate => {
            if (used.has(candidate) || candidate.kind !== kind) return false;
            if (descriptor.stableAttachmentId) return candidate.stableAttachmentId === descriptor.stableAttachmentId;
            if (descriptor.src && candidate.source === descriptor.src) return true;
            if (descriptor.attachmentKey && candidate.attachmentKey === descriptor.attachmentKey) return true;
            return Number.isInteger(descriptor.index) && candidate.index === descriptor.index;
          });
          const filename = this.escapeHtml(asset?.filename || descriptor.filename || t('exportAttachment'));
          if (!asset) {
            return '<div class="attachment-note unavailable"><strong>' + filename + '</strong><span>' +
              this.escapeHtml(t('exportAttachmentUnavailable')) + '</span></div>';
          }
          used.add(asset);
          const source = getAssetSource(asset);
          const link = '<a download="' + this.escapeHtml(asset.filename) + '" href="' + source + '">' + filename + '</a>';
          return kind === 'audio'
            ? '<div class="audio-attachment"><audio controls preload="metadata" src="' + source + '"></audio>' + link + '</div>'
            : '<div class="file-attachment">' + link + '</div>';
        }).join('');
      };
      const descriptors = message.exportMedia || message.media || [];
      const hasVideo = items => items.some(media => (media.kind || inferAttachmentKind({
        mimeType: media.mimeType, filename: media.filename, src: media.src
      })) === 'video');
      const attachmentVideoExpected = message.mediaHint === 'video' || hasVideo(descriptors.filter(media => media.role !== 'quoted'));
      const mediaHtml = renderMediaGroup('attachment', attachmentVideoExpected) + renderOtherAttachments('attachment');
      const album = albumStatusByMessage.get(messageId);
      const albumWarning = album && !album.complete
        ? '<div class="media-warning">' + this.escapeHtml(t('exportAlbumIncomplete', [String(album.expected), String(album.saved)])) + '</div>' : '';
      const missingImageCount = unavailableImagesByMessage.get(messageId) || 0;
      const missingImagesHtml = missingImageCount
        ? '<div class="media-warning">' + this.escapeHtml(t('exportMissingImages', [String(missingImageCount)])) + '</div>'
        : '';
      const quoteVideoExpected = message.quote?.mediaHint === 'video' ||
        hasVideo(descriptors.filter(media => media.role === 'quoted')) || hasVideo(message.quote?.media || []);
      const quoteAssetsHtml = renderMediaGroup('quoted', quoteVideoExpected) + renderOtherAttachments('quoted');


      const quoteHtml = message.quote ? `<aside class="quoted-message">
        <div class="quoted-label">↩ ${this.escapeHtml(message.quote.sender || t('exportQuotedMessage'))}</div>
        ${message.quote.text ? `<div class="quoted-text">${this.escapeHtml(message.quote.text).replace(/\n/g, '<br>')}</div>` : ''}
        ${quoteAssetsHtml ? `<div class="quoted-media">${quoteAssetsHtml}</div>` : (message.quote.mediaHint ? `<div class="quoted-text">${this.escapeHtml(t('exportMediaAttachment'))}</div>` : '')}
      </aside>` : '';

      return `<article class="message ${message.type === 'outgoing' ? 'outgoing' : 'incoming'}">
        <div class="meta">${this.escapeHtml(message.sender)} · ${this.escapeHtml(message.timestamp)}</div>
        ${quoteHtml}
        <div class="text">${this.escapeHtml(message.text).replace(/\n/g, '<br>')}</div>
        <div class="media">${mediaHtml}${missingImagesHtml}${albumWarning}</div>
      </article>`;
    }).join('\n');

    return `<!doctype html>
<html lang="${document.documentElement.lang || 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${this.escapeHtml(title)}</title>
  <style>
    body { background:#e5ddd5; color:#111; font:14px/1.45 Arial,sans-serif; margin:0; }
    main { max-width:900px; margin:0 auto; padding:24px; }
    header { background:#fff; border-radius:8px; margin-bottom:16px; padding:18px; }
    .export-range-summary { background:#f4fff7; border:1px solid #bfe8cc; border-radius:8px; color:#315b40; margin-bottom:16px; padding:12px 14px; }
    .message { background:#fff; border-radius:8px; margin:8px 0; max-width:78%; padding:10px 12px; word-break:break-word; }
    .outgoing { background:#d9fdd3; margin-left:auto; } .incoming { margin-right:auto; }
    .meta { color:#667781; font-size:12px; margin-bottom:5px; } .media { display:grid; gap:8px; margin-top:8px; }
    .quoted-message { border-left:4px solid #00a884; background:rgba(0,0,0,.045); border-radius:4px; margin:0 0 8px; padding:7px 9px; }
    .quoted-label { color:#008069; font-size:12px; font-weight:700; } .quoted-text { color:#3b4a54; font-size:13px; margin-top:3px; }
    .quoted-media { display:flex; gap:6px; margin-top:6px; } .quoted-media img, .quoted-media video { max-height:100px; max-width:180px; }
    img, video { border-radius:6px; max-height:480px; max-width:100%; } video { background:#000; }
    .video-unavailable { margin:0; position:relative; } .video-unavailable figcaption, .media-warning, .attachment-note.unavailable { background:#fff3cd; border-radius:4px; color:#664d03; font-size:12px; margin-top:5px; padding:6px 8px; }
    .file-attachment, .audio-attachment, .attachment-note { background:#f5f7f8; border:1px solid #d7e0e4; border-radius:5px; padding:8px 10px; }
    .audio-attachment { display:grid; gap:5px; max-width:420px; } .audio-attachment audio { max-width:100%; }
    .attachment-note { display:flex; flex-wrap:wrap; gap:6px 12px; } .attachment-note span { color:#667781; }
  </style>
</head>
<body><main><header><h1>${this.escapeHtml(title)}</h1><div>${this.escapeHtml(t('exportGeneratedOn'))}: ${this.escapeHtml(new Date().toLocaleString())}</div></header>${messageHtml}</main></body>
</html>`;
  }

  async exportHtmlArchive(messages, range = null, title = this.getConversationTitle()) {
    this.showExportProgress(t('exportProcessingMedia'));
    const { assets, mediaByMessage, unavailableVideos, unavailableAttachments, unavailableImagesByMessage, albumStatusByMessage, incompleteAlbums } =
      await this.collectMediaAssets(messages, { includeVideos: true, includeOther: true });
    const zip = new JSZip();

    const html = this.createConversationHtml(messages, mediaByMessage, range, { unavailableImagesByMessage, albumStatusByMessage, title });
    zip.file('index.html', html);
    zip.file('export-info.json', JSON.stringify({
      schemaVersion: 2, extensionVersion: typeof chrome !== 'undefined' ? chrome.runtime?.getManifest?.().version || '' : '',
      generatedAt: new Date().toISOString(), messages: messages.length,
      savedAttachments: assets.length, unavailableVideos, unavailableAttachments, incompleteAlbums
    }, null, 2));
    zip.file('attachments.json', JSON.stringify(messages.map(message => ({
      messageId: this.createMessageId(message), sender: message.sender, timestamp: message.timestamp,
      album: albumStatusByMessage.get(this.createMessageId(message)) || null,
      failures: message.exportFailures || [],
      attachments: (message.exportMedia || []).map(media => ({ kind: media.kind, filename: media.filename || '',
        index: media.index, albumPosition: media.albumPosition })),
      saved: (mediaByMessage.get(this.createMessageId(message)) || []).map(asset => ({
        kind: asset.kind, filename: 'media/' + asset.filename, index: asset.index, albumPosition: asset.albumPosition
      }))
    })), null, 2));
    messages.forEach(message => { delete message.exportMedia; delete message.exportFailures; });
    assets.forEach(asset => zip.file('media/' + asset.filename, asset.blob));

    const archive = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    this.downloadBlob(archive, this.getExportFilePrefix(range, title) + '.zip');
    return { unavailableVideos, unavailableAttachments, incompleteAlbums };
  }

  sanitizeWordText(value) {
    // XML 1.0 rejects these control characters. One invisible character in a
    // WhatsApp message must not invalidate the entire DOCX package.
    return String(value || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  }

  async getWordImageCandidates(message) {
    const local = await this.getWhatsAppLocalMedia(message).catch(() => null);
    const galleryItems = !local?.authoritative && message.element instanceof Element
      ? await this.captureExpandedAlbumMedia(message, { includeVideos: false })
      : [];
    const items = this.mergeAlbumMediaItems(await this.getExportMediaItems(message, local), galleryItems, message.albumManifest);
    const seen = new Set();
    return items.filter(media => media.kind === 'image' && !media.isVideoPoster && (media.src || media.blob instanceof Blob))
      .filter(media => {
        const identity = this.getMediaScopedIdentity(media, media.index);
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
  }


  async fetchMediaBlob(media, timeoutMs = 15000) {
    if (media.blob instanceof Blob) return this.validateAttachmentBlob(media);
    if (media.localFilehash) {
      const cached = await this.readWhatsAppCachedMedia(media.localFilehash, media.mimeType);
      if (cached) return this.validateAttachmentBlob({ ...media, blob: cached });
    }
    if (this.canDirectDownloadWhatsAppMedia(media)) {
      const downloaded = await this.downloadWhatsAppMediaDirect(media);
      if (downloaded) return this.validateAttachmentBlob({ ...media, blob: downloaded });
    }
    if (!media.src || /^(?:attachment:|gallery:|persistent:|whatsapp-cache:)/i.test(media.src)) {
      throw new Error(media.localFilehash
        ? 'WhatsApp media cache entry is unavailable'
        : 'Attachment requires a scoped download');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const streamVideo = media.kind === 'video' && /\/stream\/video(?:[/?]|$)/i.test(media.src || '');
      const response = await fetch(media.src, {
        signal: controller.signal,
        headers: streamVideo ? { Range: 'bytes=0-' } : undefined,
        credentials: streamVideo ? 'include' : 'same-origin'
      });
      if (!response.ok) throw new Error(`Media request failed with ${response.status}`);
      const blob = await response.blob();
      return await this.validateAttachmentBlob({ ...media, blob });
    } finally {
      clearTimeout(timeout);
    }
  }

  async mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        try {
          results[index] = await mapper(items[index], index);
        } catch (error) {
          results[index] = { error };
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  async fetchBestWordImages(mediaItems) {
    const fetched = await this.mapWithConcurrency(mediaItems, 3, async media => ({
      media,
      blob: await this.fetchMediaBlob(media)
    }));
    const valid = fetched.filter(result => result?.blob instanceof Blob);
    fetched.filter(result => result?.error).forEach(result => {
      console.warn('Unable to fetch image for Word export:', result.error);
    });

    const bestRenditions = chooseBestAttachmentRenditions(valid.map(result => ({
      ...result,
      kind: 'image',
      source: result.media.src,
      role: result.media.role || 'attachment',
      attachmentKey: result.media.attachmentKey,
      stableAttachmentId: result.media.stableAttachmentId,
      renditionGroupId: result.media.renditionGroupId
    })));
    return bestRenditions.map(({ media, blob }) => ({ media, blob }));
  }

  async prepareWordImage(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const image = await new Promise((resolve, reject) => {
        const element = new Image();
        element.onload = () => resolve(element);
        element.onerror = () => reject(new Error('The image could not be decoded'));
        element.src = url;
      });
      const sourceWidth = Math.max(1, image.naturalWidth);
      const sourceHeight = Math.max(1, image.naturalHeight);
      const sourceType = this.getMediaExtension(blob.type, 'image');
      const supported = ['jpg', 'png', 'gif', 'bmp'].includes(sourceType);
      const mustOptimize = !supported || blob.size > 350 * 1024 ||
                           sourceWidth > 1600 || sourceHeight > 1600;
      let outputBlob = blob;
      let outputType = sourceType;
      let outputWidth = sourceWidth;
      let outputHeight = sourceHeight;

      if (mustOptimize) {
        const scale = Math.min(1, WORD_IMAGE_MAX_DIMENSION / sourceWidth, WORD_IMAGE_MAX_DIMENSION / sourceHeight);
        outputWidth = Math.max(1, Math.round(sourceWidth * scale));
        outputHeight = Math.max(1, Math.round(sourceHeight * scale));
        const canvas = document.createElement('canvas');
        canvas.width = outputWidth;
        canvas.height = outputHeight;
        const context = canvas.getContext('2d', { alpha: false });
        if (!context) throw new Error('Image canvas is unavailable');
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, outputWidth, outputHeight);
        context.drawImage(image, 0, 0, outputWidth, outputHeight);
        outputBlob = await new Promise((resolve, reject) => {
          canvas.toBlob(result => result ? resolve(result) : reject(new Error('Image compression failed')), 'image/jpeg', 0.72);
        });
        outputType = 'jpg';
        canvas.width = 1;
        canvas.height = 1;
      }

      const displayScale = Math.min(1, 520 / outputWidth, 520 / outputHeight);
      return {
        blob: outputBlob,
        type: outputType,
        transformation: {
          width: Math.max(1, Math.round(outputWidth * displayScale)),
          height: Math.max(1, Math.round(outputHeight * displayScale))
        }
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async createWordImageRun(asset) {
    const prepared = await this.prepareWordImage(asset.blob);
    return {
      run: new ImageRun({
        data: await prepared.blob.arrayBuffer(),
        type: prepared.type,
        transformation: prepared.transformation
      }),
      bytes: prepared.blob.size
    };
  }

  async exportWordDocument(messages, range = null, chatTitle = this.getConversationTitle()) {
    this.showExportProgress(t('exportProcessingMedia'));
    const title = chatTitle || 'WhatsApp Conversation';
    const children = [
      new Paragraph({ text: this.sanitizeWordText(title), heading: HeadingLevel.HEADING_1 }),
      new Paragraph({ text: `${t('exportGeneratedOn')}: ${new Date().toLocaleString()}` })
    ];
    if (range) {
      const coverage = this.getMessageCoverage(messages);
      children.push(
        new Paragraph({ text: t('exportSelectedRange') + ': ' + range.startDate + ' → ' + range.endDate }),
        new Paragraph({
          text: t('exportActualCoverage') + ': ' +
            (coverage?.first.timestamp || t('historyDateUnknown')) + ' → ' +
            (coverage?.last.timestamp || t('historyDateUnknown'))
        })
      );
    }
    const candidatesByMessage = [];
    // Album scans drive WhatsApp's single global viewer, so process messages serially.
    for (const message of messages) {
      candidatesByMessage.push({ message, media: await this.getWordImageCandidates(message) });
    }
    const totalImages = candidatesByMessage.reduce((total, entry) => total + entry.media.length, 0);
    let processedImages = 0;
    let skippedImages = 0;
    let embeddedBytes = 0;

    for (const { message, media } of candidatesByMessage) {
      children.push(new Paragraph({
        children: [new TextRun({
          text: this.sanitizeWordText(`[${message.timestamp}] ${message.sender}: ${message.text}`)
        })],
        spacing: { before: 160 }
      }));

      const bestImages = await this.fetchBestWordImages(media);
      const failedImages = Math.max(0, media.length - bestImages.length);
      skippedImages += failedImages;
      if (failedImages) children.push(new Paragraph({ text: t('exportMissingImages', [String(failedImages)]) }));
      const album = message.albumManifest;
      if (album && !album.complete) children.push(new Paragraph({
        text: t('exportAlbumIncomplete', [String(album.expected), String(album.captured || 0)])
      }));
      await Promise.all(bestImages.map(asset => asset.media.persistentKey
        ? Promise.resolve()
        : this.persistMediaAsset(message, asset.media, asset.blob, asset.media)));
      let quotedLabelAdded = false;
      for (const asset of bestImages) {
        processedImages++;
        this.showExportProgress(t('wordExportImageProgress', [
          String(Math.min(processedImages, totalImages)),
          String(totalImages)
        ]));
        try {
          const prepared = await this.createWordImageRun(asset);
          if (embeddedBytes + prepared.bytes > WORD_MEDIA_BUDGET_BYTES) {
            skippedImages++;
            continue;
          }

          if (asset.media.role === 'quoted' && !quotedLabelAdded) {
            children.push(new Paragraph({
              children: [new TextRun({ text: `↩ ${t('exportQuotedMessage')}`, italics: true })],
              spacing: { before: 80 }
            }));
            quotedLabelAdded = true;
          }
          children.push(new Paragraph({ children: [prepared.run] }));
          embeddedBytes += prepared.bytes;
        } catch (error) {
          skippedImages++;
          console.warn('Unable to embed image in Word export:', error);
        }
        // Yield between images so WhatsApp remains responsive and progress can
        // repaint even for large conversations.
        await this.sleep(0);
      }
      processedImages += Math.max(0, media.length - bestImages.length);
    }

    if (skippedImages > 0) {
      children.push(new Paragraph({
        children: [new TextRun({
          text: t('wordExportSkippedImages', [String(skippedImages)]),
          italics: true,
          color: '777777'
        })],
        spacing: { before: 200 }
      }));
    }

    this.showExportProgress(t('wordExportBuilding'));
    await this.sleep(50);
    const wordDocument = new Document({ sections: [{ children }] });
    // toBlob is docx's browser-native path and avoids holding both a large
    // ArrayBuffer and a second Blob copy at the peak of the export.
    const file = await Packer.toBlob(wordDocument);
    if (!(file instanceof Blob) || file.size === 0) {
      throw new Error(t('wordExportEmptyError'));
    }
    this.downloadBlob(file, this.getExportFilePrefix(range, chatTitle) + '.docx');
  }

  showInstructionsDialog() {
    return new Promise((resolve) => {
      // Create modal for instructions input
      const modal = document.createElement('div');
      modal.className = 'ai-modal';
      modal.id = 'instructions-modal';
      modal.innerHTML = `
        <div class="ai-modal-content">
          <h3>${t('instructionsTitle')}</h3>
          <p>${t('instructionsDesc')}</p>
          <textarea id="message-instructions" placeholder="${t('instructionsPlaceholder')}" rows="4"></textarea>
          <div class="ai-modal-buttons">
            <button id="skip-instructions" class="ai-button secondary">${t('btnSkip')}</button>
            <button id="apply-instructions" class="ai-button primary">${t('btnApplyInstructions')}</button>
          </div>
        </div>
      `;

      document.body.appendChild(modal);

      // Focus on textarea
      const textarea = modal.querySelector('#message-instructions');
      textarea.focus();

      // Handle skip button
      modal.querySelector('#skip-instructions').addEventListener('click', () => {
        document.body.removeChild(modal);
        resolve(''); // Return empty string if skipped
      });

      // Handle apply button
      modal.querySelector('#apply-instructions').addEventListener('click', () => {
        const instructions = textarea.value.trim();
        document.body.removeChild(modal);
        resolve(instructions);
      });

      // Handle enter key in textarea (Ctrl+Enter to apply)
      textarea.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'Enter') {
          const instructions = textarea.value.trim();
          document.body.removeChild(modal);
          resolve(instructions);
        } else if (e.key === 'Escape') {
          document.body.removeChild(modal);
          resolve('');
        }
      });

      // Handle backdrop click
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          document.body.removeChild(modal);
          resolve('');
        }
      });
    });
  }

  async generateResponse() {
    if (this.aiProvider === 'deepseek') {
      if (!this.deepseekApiKey || this.deepseekApiKey.trim() === '') {
        this.showNotification(t('errorNoDeepSeekApiKey'), 'error');
        this.openSettings();
        return;
      }
      if (!this.deepseekApiKey.startsWith('sk-')) {
        this.showNotification(t('errorInvalidDeepSeekApiKeyFormat'), 'error');
        this.openSettings();
        return;
      }
    } else {
      if (!this.apiKey || this.apiKey.trim() === '') {
        this.showNotification(t('errorNoApiKey'), 'error');
        this.openSettings();
        return;
      }

      // Basic API key format validation
      if (!this.apiKey.startsWith('AIza')) {
        this.showNotification(t('errorInvalidApiKeyFormat'), 'error');
        this.openSettings();
        return;
      }
    }

    try {
      // Show instructions dialog first
      const messageInstructions = await this.showInstructionsDialog();

      this.showNotification(t('notifyAnalyzing'), 'info');

      const messages = await this.extractMessages();

      if (messages.length === 0) {
        this.showNotification(t('warnNoMessages'), 'warning');
        return;
      }

      const images = await this.extractRecentImages();
      if (images.length > 0) {
        if (this.aiProvider === 'deepseek') {
          this.showNotification(t('warnImagesNotSupportedDeepSeek'), 'warning');
        } else {
          this.showNotification(t('notifyImagesAttached', [String(images.length)]), 'info');
        }
      }

      this.showNotification(t('notifyGenerating'), 'info');

      const conversationText = this.formatConversationForAI(messages, messageInstructions);
      const response = await this.callAI(conversationText, images);

      if (response) {
        this.displayAIResponse(response);
        this.showNotification(t('notifyGenerateSuccess'), 'success');
      }
    } catch (error) {
      console.error('AI generation error:', error);

      let errorMessage = t('errorGenerateDefault');

      if (error.message.includes('404')) {
        errorMessage = t('errorApiNotFound');
      } else if (error.message.includes('403')) {
        errorMessage = t('errorApiForbidden');
      } else if (error.message.includes('429')) {
        errorMessage = t('errorRateLimit');
      } else if (error.message.includes('API Error')) {
        errorMessage = error.message;
      }

      this.showNotification(errorMessage, 'error');
    }
  }

  async callAI(conversationText, images = []) {
    if (this.aiProvider === 'deepseek') {
      // DeepSeek's API doesn't support image input yet, so images are ignored here
      return this.callDeepSeekAPI(conversationText);
    }
    return this.callGeminiAPI(conversationText, images);
  }

  buildUserPrompt(conversationText, imageCount = 0) {
    const imageNote = imageCount > 0
      ? `\n\n(${imageCount} image(s) from the recent conversation are attached below — use them as visual context if relevant.)`
      : '';

    return `I'm providing you with a WhatsApp conversation. Please analyze the context and generate an appropriate response that would fit naturally as the next message in this conversation.

${conversationText}${imageNote}

Based on the conversation context above, generate a natural and appropriate response. Consider:
- The tone and style of the conversation
- The most recent messages and their context
- The relationship between the participants
- Any questions or topics that need addressing

Your response:`;
  }

  async extractRecentImages(maxImages = 3) {
    const chatContainer = this.getChatContainer();
    if (!chatContainer) return [];

    // Try selectors from most to least specific, matching the same fallback style
    // used elsewhere in this file since WhatsApp's DOM structure is undocumented
    const selectors = [
      '[data-testid="image-thumb"] img[src^="blob:"]',
      'img[data-testid="image-thumb"][src^="blob:"]',
      'img[src^="blob:"]'
    ];

    let imgElements = [];
    for (const selector of selectors) {
      imgElements = Array.from(chatContainer.querySelectorAll(selector));
      if (imgElements.length > 0) break;
    }

    const recentImages = imgElements.slice(-maxImages);
    const attachments = [];

    for (const img of recentImages) {
      try {
        const response = await fetch(img.src);
        const blob = await response.blob();
        const data = await this.blobToBase64(blob);
        attachments.push({ mimeType: blob.type || 'image/jpeg', data });
      } catch (error) {
        console.error('Failed to read image for AI attachment:', error);
      }
    }

    return attachments;
  }

  blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async callDeepSeekAPI(conversationText) {
    const systemPrompt = this.systemInstructions || t('defaultSystemInstructions');
    const userPrompt = this.buildUserPrompt(conversationText);

    try {
      const response = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.deepseekApiKey}`
        },
        body: JSON.stringify({
          model: this.deepseekModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ],
          temperature: 0.7,
          max_tokens: 1024
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('API Error Details:', errorData);
        throw new Error(`API Error: ${response.status} - ${errorData.error?.message || 'Unknown error'}`);
      }

      const data = await response.json();
      const generatedText = data.choices?.[0]?.message?.content;

      if (!generatedText || generatedText.trim() === '') {
        console.error('No text found in response structure:', JSON.stringify(data, null, 2));
        throw new Error('No text generated by AI');
      }

      return generatedText.trim();
    } catch (error) {
      console.error('DeepSeek API error:', error);
      throw error;
    }
  }

  async callGeminiAPI(conversationText, images = []) {
    const systemPrompt = this.systemInstructions || t('defaultSystemInstructions');
    const prompt = `${systemPrompt}\n\n${this.buildUserPrompt(conversationText, images.length)}`;

    const parts = [
      { text: prompt },
      ...images.map(image => ({
        inline_data: { mime_type: image.mimeType, data: image.data }
      }))
    ];

    try {
      const response = await fetch(GEMINI_GENERATE_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey
        },
        body: JSON.stringify({
          contents: [{
            parts: parts
          }],
          generationConfig: {
            temperature: 0.7,
            topK: 40,
            topP: 0.95,
            maxOutputTokens: 1024,
          },
          safetySettings: [
            {
              category: "HARM_CATEGORY_HARASSMENT",
              threshold: "BLOCK_MEDIUM_AND_ABOVE"
            },
            {
              category: "HARM_CATEGORY_HATE_SPEECH",
              threshold: "BLOCK_MEDIUM_AND_ABOVE"
            },
            {
              category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
              threshold: "BLOCK_MEDIUM_AND_ABOVE"
            },
            {
              category: "HARM_CATEGORY_DANGEROUS_CONTENT",
              threshold: "BLOCK_MEDIUM_AND_ABOVE"
            }
          ]
        })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        console.error('API Error Details:', errorData);
        throw new Error(`API Error: ${response.status} - ${errorData.error?.message || 'Unknown error'}`);
      }

      const data = await response.json();
      // Check if response was truncated due to max tokens
      const finishReason = data.candidates?.[0]?.finishReason;
      if (finishReason === 'MAX_TOKENS') {
        console.warn('Response was truncated due to max tokens limit');
      }
      
      // Try different possible response structures
      let generatedText = null;
      
      // Gemini 3.5 may return reasoning parts before its visible answer. Only
      // show non-thought text to the user, while retaining compatibility with
      // the older single-part response structure.
      const responseParts = data.candidates?.[0]?.content?.parts || [];
      const visibleTextParts = responseParts.filter(part => part.text && !part.thought);
      if (visibleTextParts.length > 0) {
        generatedText = visibleTextParts.map(part => part.text).join('\n');
      }
      // Standard Gemini response structure
      else if (responseParts[0]?.text) {
        generatedText = responseParts[0].text;
      }
      // Alternative structure - sometimes content is directly text
      else if (data.candidates?.[0]?.content && typeof data.candidates[0].content === 'string') {
        generatedText = data.candidates[0].content;
      }
      // Another possible structure
      else if (data.candidates?.[0]?.text) {
        generatedText = data.candidates[0].text;
      }
      // Check if response contains the text at root level
      else if (data.text) {
        generatedText = data.text;
      }
      
      if (!generatedText || generatedText.trim() === '') {
        console.error('No text found in response structure:', JSON.stringify(data, null, 2));
        
        // If MAX_TOKENS, show a more helpful error
        if (finishReason === 'MAX_TOKENS') {
          throw new Error('Response was truncated due to length limits. Try using fewer messages or shorter instructions.');
        }
        
        throw new Error('No text generated by AI');
      }
      
      return generatedText.trim();
    } catch (error) {
      console.error('Gemini API error:', error);
      throw error;
    }
  }

  displayAIResponse(response) {
    // Create modal to display AI response
    const modal = document.createElement('div');
    modal.id = 'ai-response-modal';
    modal.innerHTML = `
      <div class="ai-modal-content">
        <div class="ai-modal-header">
          <h3>${t('aiResponseTitle')}</h3>
          <button class="ai-modal-close">&times;</button>
        </div>
        <div class="ai-modal-body">
          <textarea id="ai-response-text" readonly></textarea>
          <div class="ai-modal-actions">
            <button id="copy-response">${t('btnCopyClipboard')}</button>
            <button id="insert-response">${t('btnInsertChat')}</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // Set via .value (not innerHTML) so AI-generated text can never be parsed as markup
    modal.querySelector('#ai-response-text').value = response;

    // Add event listeners
    modal.querySelector('.ai-modal-close').addEventListener('click', () => {
      document.body.removeChild(modal);
    });
    
    document.getElementById('copy-response').addEventListener('click', () => {
      navigator.clipboard.writeText(response);
      this.showNotification(t('notifyCopied'), 'success');
    });
    
    document.getElementById('insert-response').addEventListener('click', () => {
      this.insertResponseIntoChat(response);
      document.body.removeChild(modal);
    });
  }

  insertResponseIntoChat(response) {
    const messageInput = document.querySelector('[data-testid="message-input"]') ||
                        document.querySelector('#main footer div[contenteditable="true"]') ||
                        document.querySelector('div[data-tab="10"]');
    
    if (messageInput) {
      messageInput.focus();

      // Use different methods depending on the input type
      if (messageInput.contentEditable === 'true') {
        // Insert as text nodes (never parsed as HTML) so AI output can't inject markup/scripts
        messageInput.innerHTML = '';
        const lines = response.split('\n');
        lines.forEach((line, index) => {
          messageInput.appendChild(document.createTextNode(line));
          if (index < lines.length - 1) {
            messageInput.appendChild(document.createElement('br'));
          }
        });

        // Move cursor to the end so the agent can keep typing/editing
        const range = document.createRange();
        const selection = window.getSelection();
        range.selectNodeContents(messageInput);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);

        // Trigger input event
        const event = new Event('input', { bubbles: true });
        messageInput.dispatchEvent(event);
      } else {
        messageInput.value = response;
        
        // Trigger change event
        const event = new Event('change', { bubbles: true });
        messageInput.dispatchEvent(event);
      }
      
      this.showNotification(t('notifyInserted'), 'success');
    } else {
      this.showNotification(t('errorNoInputField'), 'error');
    }
  }

  openSettings() {
    // Create settings modal
    const modal = document.createElement('div');
    modal.id = 'ai-settings-modal';
    modal.innerHTML = `
      <div class="ai-modal-content">
        <div class="ai-modal-header">
          <h3>${t('settingsTitle')}</h3>
          <button class="ai-modal-close">&times;</button>
        </div>
        <div class="ai-modal-body">
          <div class="setting-group">
            <label for="ai-provider">${t('labelProvider')}</label>
            <select id="ai-provider">
              <option value="gemini">${t('providerGemini')}</option>
              <option value="deepseek">${t('providerDeepSeek')}</option>
            </select>
          </div>

          <div class="setting-group" id="gemini-settings-group">
            <label for="gemini-api-key">${t('labelApiKey')}</label>
            <input type="password" id="gemini-api-key" placeholder="${t('placeholderApiKey')}">
            <small>
              ${t('apiKeyStep1')}<br>
              ${t('apiKeyStep2')}<br>
              ${t('apiKeyStep3')}<br>
              ${t('apiKeyStep4')}
            </small>
          </div>

          <div class="setting-group" id="deepseek-settings-group">
            <label for="deepseek-api-key">${t('labelDeepSeekApiKey')}</label>
            <input type="password" id="deepseek-api-key" placeholder="${t('placeholderDeepSeekApiKey')}">
            <small>
              ${t('deepSeekApiKeyStep1')}<br>
              ${t('deepSeekApiKeyStep2')}<br>
              ${t('deepSeekApiKeyStep3')}<br>
              ${t('deepSeekApiKeyStep4')}
            </small>
            <label for="deepseek-model" style="margin-top: 10px;">${t('labelDeepSeekModel')}</label>
            <select id="deepseek-model">
              <option value="deepseek-v4-flash">${t('modelDeepSeekFlash')}</option>
              <option value="deepseek-v4-pro">${t('modelDeepSeekPro')}</option>
            </select>
          </div>

          <div class="setting-group">
            <label for="system-instructions">${t('labelSystemInstructions')}</label>
            <textarea id="system-instructions" placeholder="${t('placeholderSystemInstructions')}" rows="6"></textarea>
            <small>
              <strong>${t('systemInstructionsHelpTitle')}</strong> ${t('systemInstructionsHelpDesc')}<br>
              <strong>${t('examplesTitle')}</strong><br>
              • ${t('example1')}<br>
              • ${t('example2')}<br>
              • ${t('example3')}<br>
              • ${t('example4')}
            </small>
          </div>

          <div class="setting-group">
            <details>
              <summary style="cursor: pointer; margin-bottom: 10px; font-weight: 500;">${t('presetSectionTitle')}</summary>
              <div class="preset-buttons">
                <button type="button" class="preset-btn" data-preset="professional">${t('presetProfessional')}</button>
                <button type="button" class="preset-btn" data-preset="friendly">${t('presetFriendly')}</button>
                <button type="button" class="preset-btn" data-preset="brief">${t('presetBrief')}</button>
                <button type="button" class="preset-btn" data-preset="creative">${t('presetCreative')}</button>
                <button type="button" class="preset-btn" data-preset="support">${t('presetSupport')}</button>
                <button type="button" class="preset-btn" data-preset="translator">${t('presetTranslator')}</button>
              </div>
            </details>
          </div>

          <div class="setting-group">
            <label>${t('labelTestConnection')}</label>
            <button id="test-api" type="button" style="padding: 8px 16px; background: #17a2b8; color: white; border: none; border-radius: 4px; cursor: pointer;">${t('btnTestConnection')}</button>
          </div>
          <div class="ai-modal-actions">
            <button id="save-settings">${t('btnSaveSettings')}</button>
          </div>
        </div>
      </div>
    `;
    
    document.body.appendChild(modal);

    // Set the provider/model dropdowns to the currently saved values and
    // show only the API key group that matches the selected provider
    const providerSelect = modal.querySelector('#ai-provider');
    const geminiApiKeyInput = modal.querySelector('#gemini-api-key');
    const deepSeekApiKeyInput = modal.querySelector('#deepseek-api-key');
    const systemInstructionsInput = modal.querySelector('#system-instructions');
    const geminiGroup = modal.querySelector('#gemini-settings-group');
    const deepseekGroup = modal.querySelector('#deepseek-settings-group');
    providerSelect.value = this.aiProvider;
    geminiApiKeyInput.value = this.apiKey;
    deepSeekApiKeyInput.value = this.deepseekApiKey;
    systemInstructionsInput.value = this.systemInstructions;
    modal.querySelector('#deepseek-model').value = this.deepseekModel;

    const toggleProviderGroups = () => {
      const isDeepSeek = providerSelect.value === 'deepseek';
      geminiGroup.style.display = isDeepSeek ? 'none' : 'block';
      deepseekGroup.style.display = isDeepSeek ? 'block' : 'none';
    };
    toggleProviderGroups();
    providerSelect.addEventListener('change', toggleProviderGroups);

    // Preset instructions
    const presets = {
      professional: t('presetProfessionalText'),
      friendly: t('presetFriendlyText'),
      brief: t('presetBriefText'),
      creative: t('presetCreativeText'),
      support: t('presetSupportText'),
      translator: t('presetTranslatorText')
    };
    
    // Add event listeners for preset buttons
    modal.querySelectorAll('.preset-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const preset = btn.getAttribute('data-preset');
        const textarea = document.getElementById('system-instructions');
        textarea.value = presets[preset];
        
        // Visual feedback
        btn.style.background = '#25d366';
        btn.style.color = 'white';
        setTimeout(() => {
          btn.style.background = '';
          btn.style.color = '';
        }, 500);
      });
    });
    
    // Add event listeners
    modal.querySelector('.ai-modal-close').addEventListener('click', () => {
      document.body.removeChild(modal);
    });
    
    document.getElementById('test-api').addEventListener('click', async () => {
      const isDeepSeek = providerSelect.value === 'deepseek';
      const apiKey = isDeepSeek
        ? document.getElementById('deepseek-api-key').value
        : document.getElementById('gemini-api-key').value;

      if (!apiKey) {
        this.showNotification(t('warnEnterApiKeyFirst'), 'warning');
        return;
      }

      this.showNotification(t('notifyTestingConnection'), 'info');

      try {
        const testResponse = isDeepSeek
          ? await fetch('https://api.deepseek.com/chat/completions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
              },
              body: JSON.stringify({
                model: document.getElementById('deepseek-model').value,
                messages: [{ role: 'user', content: 'Hello, this is a test.' }],
                max_tokens: 20
              })
            })
          : await fetch(GEMINI_GENERATE_ENDPOINT, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: 'Hello, this is a test.' }] }]
              })
            });

        if (testResponse.ok) {
          this.showNotification(t('notifyApiConnectionSuccess'), 'success');
        } else {
          const errorData = await testResponse.json().catch(() => ({}));
          this.showNotification(t('errorApiTestFailed', [errorData.error?.message || t('errorInvalidApiKeyGeneric')]), 'error');
        }
      } catch (error) {
        this.showNotification(t('errorApiTestNetwork'), 'error');
      }
    });

    document.getElementById('save-settings').addEventListener('click', async () => {
      const apiKey = document.getElementById('gemini-api-key').value.trim();
      const deepseekApiKey = document.getElementById('deepseek-api-key').value.trim();
      const deepseekModel = document.getElementById('deepseek-model').value;
      const systemInstructions = document.getElementById('system-instructions').value.trim();

      if (apiKey && !apiKey.startsWith('AIza')) {
        this.showNotification(t('errorInvalidApiKeyFormatSave'), 'error');
        return;
      }
      if (deepseekApiKey && !deepseekApiKey.startsWith('sk-')) {
        this.showNotification(t('errorInvalidDeepSeekApiKeyFormatSave'), 'error');
        return;
      }

      this.apiKey = apiKey;
      this.deepseekApiKey = deepseekApiKey;
      this.deepseekModel = deepseekModel;
      this.aiProvider = providerSelect.value;
      this.systemInstructions = systemInstructions || t('defaultSystemInstructions');

      try {
        await chrome.storage.local.set({
          geminiApiKey: apiKey,
          deepseekApiKey: deepseekApiKey
        });
        await chrome.storage.sync.set({
          deepseekModel: deepseekModel,
          aiProvider: this.aiProvider,
          systemInstructions: this.systemInstructions
        });
      } catch (error) {
        console.error('Unable to save settings:', error);
        this.showNotification(t('errorSettingsSaveFailed'), 'error');
        return;
      }

      this.showNotification(t('notifySettingsSaved'), 'success');
      document.body.removeChild(modal);
    });
  }

  // All notifications share one stack, so simultaneous ones never overlap.
  getNotificationStack() {
    let stack = document.getElementById('ai-notification-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'ai-notification-stack';
      document.body.appendChild(stack);
    }
    return stack;
  }

  showExportProgress(message) {
    let notification = this.exportProgressNotification;
    if (!notification || !document.body.contains(notification)) {
      notification = document.createElement('div');
      notification.className = 'ai-notification ai-notification-info ai-export-progress';
      this.getNotificationStack().appendChild(notification);
      this.exportProgressNotification = notification;
      requestAnimationFrame(() => notification.classList.add('show'));
    }
    notification.textContent = message;
  }

  clearExportProgress() {
    const notification = this.exportProgressNotification;
    this.exportProgressNotification = null;
    if (!notification) return;
    notification.classList.remove('show');
    setTimeout(() => notification.remove(), 300);
  }

  showNotification(message, type = 'info') {
    const notification = document.createElement('div');
    notification.className = `ai-notification ai-notification-${type}`;
    notification.textContent = message;
    this.getNotificationStack().appendChild(notification);

    setTimeout(() => notification.classList.add('show'), 100);
    const visibleMs = type === 'warning' || type === 'error' ? 6000 : 3000;
    setTimeout(() => {
      notification.classList.remove('show');
      setTimeout(() => notification.remove(), 300);
    }, visibleMs);
  }
}

// Listen for messages from popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'openSettings' && window.whatsappAI) {
    window.whatsappAI.openSettings();
    sendResponse({ success: true });
  }
});

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    window.whatsappAI = new WhatsAppAI();
  });
} else {
  window.whatsappAI = new WhatsAppAI();
}

} // Close the whatsappAILoaded check
