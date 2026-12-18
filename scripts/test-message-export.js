const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const { parseHTML } = require('linkedom');

(async () => {
  const mediaPolicy = await import('../src/media-policy.mjs');
  const cachePolicy = await import('../src/cache-policy.mjs');
  const messagePolicy = await import('../src/message-policy.mjs');
  const source = fs.readFileSync(require.resolve('../content.js'), 'utf8');
  const start = source.indexOf('class WhatsAppAI');
  const end = source.indexOf('// Listen for messages from popup');
  assert(start >= 0 && end > start, 'Unable to locate WhatsAppAI class');

  // Arrays from the VM context have another prototype, so compare by value.
  const assertSame = (actual, expected) => assert.strictEqual(JSON.stringify(actual), JSON.stringify(expected));

  function harness(markup = '', chatId = 'title:Test') {
    const { window } = parseHTML('<!doctype html><html><body><div id="main">' + markup + '</div></body></html>');
    const { document } = window;
    window.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 40, height: 40, right: 40, bottom: 40 });
    const stored = {};
    const context = vm.createContext({
      console: { log() {}, debug() {}, warn() {}, error: console.error },
      Blob, Element: window.Element, document, window, setTimeout, clearTimeout,
      getComputedStyle: node => node.style, requestAnimationFrame: run => run(),
      MouseEvent: window.Event, KeyboardEvent: window.Event, TextEncoder,
      indexedDB: {},
      chrome: { storage: { local: {
        get: async () => stored, getBytesInUse: async () => 0,
        set: async values => { Object.assign(stored, values); }, remove: async () => {}
      } } },
      t: key => key,
      MESSAGE_CACHE_SCHEMA_VERSION: 3, MEDIA_CACHE_MAX_AGE_MS: 24 * 60 * 60 * 1000,
      ...mediaPolicy, ...cachePolicy, ...messagePolicy, MESSAGE_CACHE_MAX_BYTES_PER_CHAT: 4000
    });
    vm.runInContext(source.slice(start, end) + '; globalThis.WhatsAppAI = WhatsAppAI;', context);
    const app = Object.create(context.WhatsAppAI.prototype);
    const notifications = [];
    Object.assign(app, {
      chatId, messageCache: new Map(), mediaAttachmentKeys: new WeakMap(), mediaAttachmentSequence: 0,
      shortDateOrder: null, videoBlobCache: new Map(), historyVideoCaptureAttempts: new Map(),
      cacheStorageWarningsShown: new Set(), scheduleCacheSave() {}, updateCacheIndicator() {},
      showNotification: message => notifications.push(message), sleep: async () => {},
      getWhatsAppMessageRecord: async () => null
    });
    const render = html => { document.getElementById('main').innerHTML = html; };
    return { app, document, window, context, stored, notifications, render };
  }

  const text = (id, when, who, body, direction = 'in') =>
    `<div data-id="${id}"><div class="message-${direction}"><div class="copyable-text" data-pre-plain-text="[${when}] ${who}: ">` +
    `<span class="selectable-text copyable-text"><span>${body}</span></span></div>` +
    `<div data-testid="msg-meta"><span data-testid="msg-time">${when.split(',')[0]}</span></div></div></div>`;
  const photo = (id, time, direction = 'in') =>
    `<div data-id="${id}"><div class="message-${direction}"><div data-testid="image-thumb"><img src="blob:${id}"></div>` +
    `<span data-testid="msg-time">${time}</span></div></div>`;
  const emoji = value => `<img class="emoji" alt="${value}" data-plain-text="${value}" src="data:image/gif;base64,AA">`;
  const DAY = '21/08/2026';
  const texts = app => app.sortMessages(app.deduplicateMessages([...app.messageCache.values()])).map(message => message.text);

  const tests = [];
  const test = (name, run) => tests.push({ name, run });

  test('message wording never removes a message', () => {
    for (const body of ['Meeting at 10:30 in room 4', 'I AM here', 'Sent to the SPAM folder', '3 PM works', '10:30', 'video', '照片', '下午 15:30 开会']) {
      const { app } = harness(text('a', '10:43, ' + DAY, 'Bob', body));
      assertSame(app.scanVisibleMessages().map(message => message.text), [body]);
    }
  });

  test('clock labels outside the body stay out of the text', () => {
    const { app } = harness('<div data-id="a"><div class="message-in"><img src="blob:a"><span class="_ao3e">0:0311:31</span><span class="_ao3e">Edited 11:31</span></div></div>');
    assert.strictEqual(app.scanVisibleMessages()[0].text, '');
  });

  test('emoji are kept and do not count as photos', () => {
    const { app } = harness(text('a', '10:43, ' + DAY, 'Bob', `Great ${emoji('😀')} job`) + text('b', '10:44, ' + DAY, 'Bob', emoji('👍')));
    const messages = app.scanVisibleMessages();
    assertSame(messages.map(message => message.text), ['Great 😀 job', '👍']);
    assert(messages.every(message => message.mediaHint === '' && message.media.length === 0));
  });

  test('direction is found inside, on, and around the scanned row', () => {
    const bubble = '<div class="copyable-text" data-pre-plain-text="[10:43, ' + DAY + '] Me: "><span class="selectable-text"><span>hi</span></span></div>';
    for (const [markup, expected] of [
      [`<div data-id="x"><div class="message-out">${bubble}</div></div>`, 'outgoing'],
      [`<div class="message-out" data-id="x">${bubble}</div>`, 'outgoing'],
      [`<div class="message-out">${bubble}</div>`, 'outgoing'],
      [`<div data-id="x"><div class="message-in">${bubble}</div></div>`, 'incoming']
    ]) assert.strictEqual(harness(markup).app.scanVisibleMessages()[0].type, expected);
  });

  test('a rescan corrects the direction stored by an older version', () => {
    const { app } = harness(text('a', '10:43, ' + DAY, 'Me', 'hi', 'out'));
    app.messageCache.set('id:a', { messageId: 'a', text: 'hi', timestamp: '10:43, ' + DAY, sender: 'Me', type: 'incoming' });
    app.refreshMessageCache();
    assert.strictEqual(app.messageCache.get('id:a').type, 'outgoing');
  });

  test('a photo after my own message is not signed with my name', () => {
    const markup = text('a', '10:00, ' + DAY, 'Bob', 'hello') + text('b', '10:01, ' + DAY, 'Me', 'hi', 'out') + photo('c', '10:02') + photo('d', '10:03', 'out');
    assertSame(harness(markup, 'id:1@g.us').app.scanVisibleMessages().map(message => message.sender), ['Bob', 'Me', 'Contact', 'Me']);
    assertSame(harness(markup, 'id:1@c.us').app.scanVisibleMessages().map(message => message.sender), ['Bob', 'Me', 'Bob', 'Me']);
  });

  test('a photo after midnight gets the next day', () => {
    const { app } = harness(text('a', '23:58, ' + DAY, 'Bob', 'late') + photo('b', '23:59') + photo('c', '00:05') + text('d', '08:00, 22/08/2026', 'Bob', 'morning'));
    const times = app.scanVisibleMessages().map(message => new Date(app.getRangeTimestamp(message.timestamp)).getDate());
    assertSame(times, [21, 21, 22, 22]);
    const alone = harness(text('a', '23:58, 31/08/2026', 'Bob', 'late') + photo('c', '00:05')).app;
    assert.strictEqual(alone.scanVisibleMessages()[1].timestamp, '00:05, 2026-09-01');
  });

  test('a message that arrived slightly late does not start a new day', () => {
    const { app } = harness(text('a', '10:05, ' + DAY, 'Bob', 'x') + photo('b', '10:03'));
    assert.strictEqual(app.scanVisibleMessages()[1].timestamp, '10:03, ' + DAY);
  });

  test('the first photo on screen is dated from the message below it', () => {
    const { app } = harness(photo('a', '09:05') + text('b', '09:10, ' + DAY, 'Bob', 'x'));
    const [message] = app.scanVisibleMessages();
    assert(app.isMessageInDateRange(message, app.createExportDateRange('2026-08-21', '2026-08-21')));
  });

  test('uncertain dates are settled by the WhatsApp record', async () => {
    const { app } = harness(photo('a', '09:05'));
    app.getWhatsAppMessageRecord = async () => ({ t: new Date(2026, 7, 20, 9, 5).getTime() / 1000 });
    app.refreshMessageCache();
    const [message] = await app.extractMessages(true);
    assert.strictEqual(message.timestamp, '09:05, 2026-08-20');
  });

  test('a guessed date never replaces an exact one', () => {
    const { app } = harness();
    const target = { timestamp: '09:05, 2026-08-20', dateConfidence: 3 };
    app.mergeMessageRecords(target, { timestamp: '09:05, 2026-08-21', dateConfidence: 1 });
    assert.strictEqual(target.timestamp, '09:05, 2026-08-20');
  });

  test('12-hour clocks work before and after the time', () => {
    const { app } = harness();
    for (const [value, hour] of [
      ['下午3:05, 2026/8/21', 15], ['上午12:05, 2026/8/21', 0], ['3:05 p. m., 21/8/2026', 15],
      ['3:05\u202fPM, 8/21/2026', 15], ['12:05 a.m., 21/8/2026', 0], ['中午12:05, 2026/8/21', 12], ['15:05, 21/08/2026', 15]
    ]) assert.strictEqual(new Date(app.parseTimestamp(value)).getHours(), hour, value);
    assert.strictEqual(app.normalizeTimestampValue('0:0311:31'), '11:31');
    assert.strictEqual(app.normalizeTimestampValue('3:05 PM'), '3:05 PM');
  });

  test('scrolling up keeps same-minute messages in order', () => {
    const { app, render } = harness(text('3', '10:43, ' + DAY, 'B', 'three') + text('4', '10:43, ' + DAY, 'B', 'four'));
    app.refreshMessageCache();
    render(text('1', '10:43, ' + DAY, 'B', 'one') + text('2', '10:43, ' + DAY, 'B', 'two') + text('3', '10:43, ' + DAY, 'B', 'three'));
    app.refreshMessageCache();
    render(text('4', '10:43, ' + DAY, 'B', 'four') + text('5', '10:43, ' + DAY, 'B', 'five'));
    app.refreshMessageCache();
    assertSame(texts(app), ['one', 'two', 'three', 'four', 'five']);
    assertSame([...app.messageCache.values()].map(message => message.text), ['one', 'two', 'three', 'four', 'five']);
  });

  test('a jump to an older part of the chat is placed by time', () => {
    const { app, render } = harness(text('9', '10:43, 22/08/2026', 'B', 'new'));
    app.refreshMessageCache();
    render(text('1', '10:43, ' + DAY, 'B', 'old'));
    app.refreshMessageCache();
    assertSame([...app.messageCache.values()].map(message => message.text), ['old', 'new']);
  });

  test('a truncated cache keeps the newest messages, even from a misordered cache', async () => {
    const { app, stored } = harness();
    for (let hour = 23; hour >= 0; hour--) {
      app.messageCache.set('id:' + hour, { messageId: String(hour), text: 'm' + hour + 'x'.repeat(200), timestamp: `${hour}:00, ${DAY}`, sender: 'B' });
    }
    assert(await app.saveCachedMessages());
    const [envelope] = Object.values(stored);
    assert(envelope.truncated);
    assert.strictEqual(envelope.entries.at(-1)[0], 'id:23');
    assert(!envelope.entries.some(([key]) => key === 'id:0'));
  });

  test('edited text replaces the cache, collapsed text does not', () => {
    const { app, render } = harness(text('a', '10:43, ' + DAY, 'B', 'price is 100'));
    app.refreshMessageCache();
    render(text('a', '10:43, ' + DAY, 'B', 'price is 200'));
    app.refreshMessageCache();
    assertSame(texts(app), ['price is 200']);
    const full = 'word '.repeat(300).trim();
    assert.strictEqual(app.chooseLiveText(full, full.slice(0, 700) + '…'), full);
  });

  const choose = async configure => {
    const { app, document } = harness();
    let result = 'open';
    app.showExportFormatDialog().then(value => { result = value; });
    configure(document);
    document.querySelector('#export-html').click();
    await new Promise(setImmediate);
    return result;
  };
  test('the default dates export today', async () => {
    const result = await choose(() => {});
    const now = new Date();
    assert.strictEqual(result.format, 'html');
    assert.strictEqual(result.range.startDate, result.range.endDate);
    assert.strictEqual(result.range.startMs, new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime());
  });
  test('clearing the start date exports the whole cache', async () => {
    const result = await choose(document => { document.querySelector('#export-start-date').value = ''; });
    assert.strictEqual(result.range, null);
  });
  test('Escape closes the dialog and never reaches WhatsApp', async () => {
    const { app, document, context } = harness();
    const listeners = {};
    context.window = { addEventListener(type, run, capture) { assert.strictEqual(capture, true); listeners[type] = run; } };
    vm.runInContext(fs.readFileSync(require.resolve('../escape-guard.js'), 'utf8'), context);
    const press = (type, key, repeat = false) => {
      const event = { key, repeat, stopped: false, prevented: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
      listeners[type]?.(event);
      return event;
    };
    let result = 'open';
    app.showExportFormatDialog().then(value => { result = value; });
    assert.strictEqual(press('keydown', 'a').stopped, false);
    assert.strictEqual(result, 'open');
    assert(press('keydown', 'Escape').stopped);
    await new Promise(setImmediate);
    assert.strictEqual(result, null);
    assert.strictEqual(document.querySelector('#export-format-modal'), null);
    assert(press('keydown', 'Escape', true).stopped, 'holding the key must not reach WhatsApp');
    assert(press('keyup', 'Escape').stopped, 'the key release belongs to the dialog too');
    assert.strictEqual(press('keydown', 'Escape').stopped, false, 'WhatsApp gets Escape back afterwards');
    assert.strictEqual(press('keyup', 'Escape').stopped, false);
  });
  test('export and sync need an open chat', () => {
    const { app, document } = harness();
    document.body.innerHTML = '<button id="export-conversation"></button><button id="load-full-history"></button><button id="clear-cache"></button>';
    const disabled = () => [...document.querySelectorAll('button')].map(button => Boolean(button.disabled));
    app.updateChatActions();
    assertSame(disabled(), [true, true, false]);
    app.historySync = { active: true };
    app.updateChatActions();
    assertSame(disabled(), [true, false, false]);
    app.historySync = null;
    document.body.insertAdjacentHTML('beforeend', '<div id="main"></div>');
    app.updateChatActions();
    assertSame(disabled(), [false, false, false]);
  });
  test('an incomplete custom range is still rejected', async () => {
    assert.strictEqual(await choose(document => {
      document.querySelector('#export-start-date').value = '';
      document.querySelector('#export-end-date').value = '2020-01-01';
    }), 'open');
    const ranged = await choose(document => { document.querySelector('#export-start-date').value = '2020-01-01'; });
    assert.strictEqual(ranged.range.startDate, '2020-01-01');
  });

  test('switching chats during an export keeps its title and cleans its media', async () => {
    const { app } = harness('', 'id:exported');
    const wiped = [];
    let title = 'Exported chat', usedTitle = '';
    app.getConversationTitle = () => title;
    app.clearExportProgress = () => {};
    app.clearPersistentMediaForChat = async chatId => { wiped.push(chatId); return true; };
    app.showExportFormatDialog = async () => ({ format: 'html', range: null });
    app.extractMessages = async () => [{ messageId: '1', chatId: 'id:exported', timestamp: '10:43, ' + DAY, text: 'x' }];
    app.exportHtmlArchive = async (_messages, _range, exportTitle) => {
      app.chatId = 'id:other';
      title = 'Other chat';
      usedTitle = exportTitle;
      app.messageCache = new Map([['id:2', { mediaRefs: [{ key: 'k' }] }]]);
      return {};
    };
    await app.exportConversation();
    assertSame(wiped, ['id:exported']);
    assert.strictEqual(usedTitle, 'Exported chat');
    assert.strictEqual(app.messageCache.get('id:2').mediaRefs.length, 1, 'the other chat must keep its media references');
  });

  test('a failed cleanup is reported as a failure', async () => {
    for (const openMediaDatabase of [async () => null, async () => { throw new Error('blocked'); }]) {
      const { app, notifications } = harness();
      app.openMediaDatabase = openMediaDatabase;
      await app.wipeExportMediaFootprint();
      assertSame(notifications, ['warnExportMediaWipeFailed']);
    }
  });

  test('only expired media is purged', async () => {
    const { app } = harness();
    let deleted = null;
    app.openMediaDatabase = async () => ({});
    app.getPersistentMediaMetadata = async () => [
      { key: 'old', updatedAt: Date.now() - 25 * 60 * 60 * 1000 }, { key: 'recent', updatedAt: Date.now() - 60 * 1000 }
    ];
    app.deletePersistentMedia = async (_database, keys) => { deleted = keys; };
    await app.purgeExpiredPersistentMedia();
    assertSame(Array.from(deleted), ['old']);
  });

  test('Word history sync captures images only', async () => {
    const { app } = harness(photo('a', '10:43, ' + DAY));
    const seen = [];
    app.updateHistorySyncUI = () => {};
    app.collectMediaAssets = async (_messages, options) => { seen.push({ ...options }); return { assets: [], unavailableVideos: 0 }; };
    for (const exportFormat of ['docx', 'html']) await app.captureVisibleHistoryMedia({ chatId: app.chatId, exportFormat });
    assertSame(seen, [{ includeVideos: false, includeOther: false }, { includeVideos: true, includeOther: true }]);
  });

  test('the menu fallback presses only the item its own menu added', async () => {
    const other = '<div class="message-in"><button id="other">Download</button></div><button id="banner">Download WhatsApp</button>';
    const { app, document } = harness(photo('a', '10:43') + other);
    const root = document.querySelector('[data-id="a"]');
    root.insertAdjacentHTML('beforeend', '<button data-testid="down-context"></button>');
    const clicked = [];
    document.body.addEventListener('click', event => clicked.push(event.target.id || 'menu'));
    root.querySelector('button').addEventListener('click', () => {
      document.body.insertAdjacentHTML('beforeend', '<div role="menuitem" id="item">Download</div>');
    });
    assert.strictEqual(await app.triggerAttachmentDownloadFromMenu(root), true);
    assertSame(clicked, ['menu', 'item']);
    assert(source.includes('triggerAttachmentDownloadFromMenu(root)'), 'the fallback needs the bubble element, not the message record');
  });

  const runExport = async ({ result = {}, messages = [{ messageId: '1', chatId: 'title:Test', timestamp: '10:43, ' + DAY, text: 'x' }], sync = { status: 'complete' } }) => {
    const { app, document, notifications } = harness();
    app.clearPersistentMediaForChat = async () => true;
    const range = app.createExportDateRange('2026-08-21', '2026-08-21');
    app.showExportFormatDialog = async () => ({ format: 'html', range });
    app.loadAllMessages = async () => { app.showExportProgress('loading'); return sync; };
    app.extractMessages = async () => messages;
    app.exportHtmlArchive = async () => { app.showExportProgress('media'); return result; };
    await app.exportConversation();
    assert.strictEqual(app.exportProgressNotification, null, 'progress must close with the export');
    assert(!document.querySelector('.ai-export-progress.show'));
    return notifications;
  };
  test('every export outcome shows exactly one notification', async () => {
    assertSame(await runExport({}), ['notifyExportSuccess']);
    assertSame(await runExport({ result: { unavailableVideos: 1, unavailableAttachments: 2, incompleteAlbums: 1 } }), ['notifyExportSuccessresultMissingItems']);
    assertSame(await runExport({ result: { incompleteAlbums: 1 } }), ['notifyExportSuccessresultIncompleteAlbums']);
    assertSame(await runExport({ messages: [] }), ['errorNoMessagesInRange']);
    assertSame(await runExport({ sync: { status: 'cancelled', reason: 'chat-change' } }), ['notifyRangeExportStopped']);
  });

  test('history sync closes its progress and reports once', async () => {
    const { app, notifications } = harness();
    app.loadAllMessages = async () => {
      app.showExportProgress('attachment');
      return { status: 'complete', count: 3, imageCaptured: 2, videoCaptured: 1, videoUnavailable: 1 };
    };
    await app.loadFullHistory();
    assertSame(notifications, ['notifyLoadedHistoryDoneresultMissingItems']);
    assert.strictEqual(app.exportProgressNotification, null);
  });

  test('simultaneous notifications share one stack', () => {
    const { app, document } = harness();
    delete app.showNotification;
    app.showExportProgress('progress');
    app.showNotification('one', 'warning');
    app.showNotification('two');
    assert.strictEqual(document.querySelectorAll('#ai-notification-stack').length, 1);
    assert.strictEqual(document.querySelector('#ai-notification-stack').children.length, 3);
  });

  test('the package contains every script in the manifest', () => {
    const manifest = JSON.parse(fs.readFileSync(require.resolve('../manifest.json'), 'utf8'));
    const packaged = fs.readFileSync(require.resolve('./package.js'), 'utf8');
    for (const file of manifest.content_scripts.flatMap(script => [...script.js, ...(script.css || [])])) {
      assert(packaged.includes("'" + file.split('/')[0] + "'"), file);
    }
  });

  test('every referenced message exists in both languages', () => {
    const path = require('path');
    const root = path.resolve(__dirname, '..');
    const read = file => fs.readFileSync(path.join(root, file), 'utf8');
    const locales = ['en', 'zh_CN'].map(locale => JSON.parse(read('_locales/' + locale + '/messages.json')));
    assertSame(Object.keys(locales[0]).sort(), Object.keys(locales[1]).sort());
    const keys = new Set(Object.values({
      calls: [...source.matchAll(/\bt\('(\w+)'/g), ...read('popup.js').matchAll(/getMessage\('(\w+)'/g)],
      markup: ['popup.html', 'help.html'].flatMap(file => [...read(file).matchAll(/data-i18n(?:-html)?="(\w+)"/g)]),
      indirect: [...source.matchAll(/'((?:historySync|notify|warn|error|result)[A-Z]\w+)'/g)],
      manifest: [...read('manifest.json').matchAll(/__MSG_(\w+)__/g)]
    }).flat().map(match => match[1]));
    assertSame([...keys].filter(key => !locales[0][key]), []);
  });

  let failed = 0;
  for (const { name, run } of tests) {
    try { await run(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name + '\n', error); }
  }
  console.log(`${tests.length - failed} message export tests passed; ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
