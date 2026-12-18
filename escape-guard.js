// WhatsApp closes the open chat on Escape. This script runs at document_start,
// before any page script, so its listeners are always first. While an extension
// dialog is open, the whole key press belongs to that dialog: content.js, which
// shares this isolated world, sets window.whatsappAIEscapeHandler.
(() => {
  'use strict';

  let ownsKeyPress = false;
  const consume = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    // Holding the key repeats it after the dialog has already closed.
    if (event.repeat && ownsKeyPress) {
      consume(event);
      return;
    }
    const handler = window.whatsappAIEscapeHandler;
    ownsKeyPress = typeof handler === 'function';
    if (!ownsKeyPress) return;
    consume(event);
    handler();
  }, true);

  window.addEventListener('keyup', event => {
    if (event.key !== 'Escape' || !ownsKeyPress) return;
    ownsKeyPress = false;
    consume(event);
  }, true);
})();
