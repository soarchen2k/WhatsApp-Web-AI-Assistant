# WhatsApp Web AI Assistant

English | [中文](README.zh-CN.md)

A Chrome extension that exports WhatsApp Web conversations and generates AI responses with Google Gemini or DeepSeek.

## Features

- 📤 **Date-range exports**: Select a start and end date, automatically load only the required history, and export an HTML ZIP with original PDF/document attachments, images, videos, audio, and multi-item albums where retrievable, or a Word document with images only
- 🤖 **AI Response Generation**: Generate contextually appropriate responses using Gemini 3.5 Flash or DeepSeek V4
- ⚙️ **Custom System Instructions**: Personalize AI behavior with custom instructions and presets
- ✨ **Smart Integration**: Insert AI-generated responses directly into WhatsApp's message input
- 📋 **Copy to Clipboard**: Easily copy generated responses for use elsewhere
- 🔒 **Privacy-Focused**: Capture, caching, and formatting happen locally; AI context is sent only when you request a response

## Installation

1. **Download or clone** this repository. Run `npm install` and `npm run build` first to generate the `dist/` directory, then load the extension.
2. **Open Chrome** and navigate to `chrome://extensions/`.
3. **Enable Developer Mode** (toggle in the top-right corner).
4. **Click "Load unpacked"** and select the extension folder.
5. **Pin the extension** to your toolbar for easy access.

## Setup

> The AI reply and settings entries are temporarily hidden. This section applies once they return. Exporting conversations needs no setup.

1. **Get an API Key** from [Google AI Studio](https://aistudio.google.com/app/apikey) or the [DeepSeek Platform](https://platform.deepseek.com/api_keys).

   For Gemini:
   - Visit [Google AI Studio](https://aistudio.google.com/app/apikey)
   - Sign in with your Google account
   - Create a new API key (free tier available)

2. **Configure the Extension**:
   - Open [WhatsApp Web](https://web.whatsapp.com)
   - Look for the green floating AI button (bottom-right corner)
   - Click the button and select "Settings"
   - Choose Gemini or DeepSeek, enter the matching API key, and save
   - Optionally customize the system instructions to personalize AI responses

## Usage

### Exporting Conversations

1. Open any WhatsApp conversation
2. Click the floating AI button
3. Select "Export Conversation"
4. Choose the date range. It defaults to today only; clear the start date to export all cached messages. With a range set, the extension loads backward to the start date, caches media in range, and restores your reading position
5. Choose an export format:
   - **HTML Archive** downloads a ZIP containing `index.html` and retrievable original attachments, including received PDF/document files, images, videos, audio, and individual items from multi-item albums. Unavailable attachments and incomplete albums are marked in the archive
   - **Word Document** downloads a `.docx` with images only; videos, files, and audio are excluded

The exported file records both the selected date range and the timestamps of the first and last matching messages. If a selected day has no messages, the archive naturally begins with the next day that does.

**v1.6.8 export fixes**

- Original attachments now come from WhatsApp Web’s own local stores first: the `model-storage` IndexedDB metadata identifies every document (including PDFs you sent), and the decrypted `lru-media-array-buffer-cache` provides the exact bytes. Preview/direct-download card recovery remains as a fallback.
- Album members are read from WhatsApp’s `message-association` table, so all hidden `+N` items are exported even when the gallery viewer does not open or cannot navigate back to its first item. A failed gallery rewind now keeps the reachable items instead of discarding the whole album.
- Document cards are detected by filename/icon/title as well as `data-testid`, and the page thumbnail inside a PDF/DOCX card is never exported as an image. Cards without stable test ids are matched by filename and position.
- ZIP `attachments.json` records actual failure reasons/stages; `export-info.json` includes the extension version and release summary.

The local-store path was verified against a real WhatsApp Web profile: received and outgoing PDFs, DOCX files, and all available album members were recovered with their original sizes and valid PDF headers. Retrieval remains best effort when WhatsApp has evicted an original from its cache or changed its private storage layout.

**v1.6.9 evicted-media recovery**

- If WhatsApp has already evicted an original from its decrypted cache, the exporter now downloads the encrypted original from the signed `deprecatedMms3Url`/`directPath` stored in `model-storage` and decrypts it locally with the message `mediaKey` (HKDF-SHA256, AES-256-CBC, HMAC-SHA256). The encrypted hash, decrypted SHA-256, and byte size are all checked against the message record.
- This recovers media that previously had no local copy at all, including the 24-second album video in the reference chat (3,824,580 bytes, 24.65 s, `video/mp4`).
- The CDN link is signed and normally valid for about 30 days. An expired link, deleted media, or changed WhatsApp media format can still make an item unavailable; it is then reported in `attachments.json`.

**v1.7.0 message export fixes**

- Message text is no longer filtered by its wording: messages that contain a time, `AM`/`PM`, or emoji are kept, and edited messages export their latest text.
- Message direction, the sender of photo/video-only messages, and their dates after midnight are corrected; messages sent in the same minute keep their on-screen order.
- Without a start date, the current cache is exported directly. Word exports capture only images while loading history.
- Messages already missing from an older cache are not restored automatically. After upgrading, clear the cache and load the history again.

**v1.7.1 export defaults and menu state**

- The start and end dates both default to today. Clear the start date to export all cached messages.
- "Export Conversation" and "Sync Full History" are greyed out while no chat is open.

**v1.7.2 hidden settings entries**

- The settings entries in the floating menu and popup are temporarily hidden. Settings only apply to AI replies, and saved values are kept.

**v1.7.3 simplified popup and help page**

- The popup and help page no longer describe AI replies until that feature returns.

**v1.7.4 updated extension description**

- The extension description now covers exports only.

**v1.7.5 shorter messages**

- One progress line while working and one result at the end. Other notices appear only when you need to act.
- Fixed overlapping notifications, unreadable warnings, and an attachment progress notice that stayed after a history sync.

**v1.7.6 Esc closes the dialog**

- Pressing Esc in the export dialog closes only the dialog, not the open chat. Keys typed while it is open no longer reach the message box.

### Generating AI Responses

> The AI reply and settings entries are temporarily hidden. This section applies once they return. Exporting conversations needs no setup.

1. Make sure your API key is configured
2. Open any WhatsApp conversation
3. Click the floating AI button
4. Select "Generate AI Response"
5. Wait for the AI to analyze and generate a response
6. Choose to copy or insert the response directly into the chat

### Customizing AI Behavior

> The AI reply and settings entries are temporarily hidden. This section applies once they return. Exporting conversations needs no setup.

1. Click the AI button and go to Settings
2. In the "System Instructions" field, enter custom instructions such as:
   - "Always respond in a professional manner"
   - "Keep responses brief and to the point"  
   - "Act as a customer support agent"
   - "Respond in Spanish with enthusiasm"
3. Use preset buttons for common instruction templates
4. Save your settings

The AI will use these instructions to tailor its responses to your needs.

## How It Works

The extension uses advanced DOM selectors to extract messages from WhatsApp Web:

- **Incoming messages**: Detected using `.message-in` class
- **Outgoing messages**: Detected using `.message-out` class
- **Message content**: Extracted from `.selectable-text` elements
- **Timestamps**: Retrieved from message metadata
- **Group chat senders**: Identified from message attributes

The 50 most recent extracted messages are formatted and sent to the selected AI provider only when you request a response.

## Technical Details

### Message Detection
```javascript
// Incoming messages (like your HTML example)
document.querySelectorAll('.message-in')

// Outgoing messages
document.querySelectorAll('.message-out')

// Message containers
document.querySelectorAll('[data-testid="msg-container"]')
```

### AI Integration
- **Models**: `gemini-3.5-flash`, `deepseek-v4-flash`, or `deepseek-v4-pro`
- **Temperature**: 0.7 (balanced creativity)
- **Max Tokens**: 1024
- **Context**: 50 most recent messages

### Supported Features
- ✅ Text messages
- ✅ Group chats
- ✅ Individual chats
- ✅ Message timestamps
- ✅ Sender identification
- ✅ Multi-item image/video albums in HTML ZIP exports, with incomplete albums marked
- ✅ Images in HTML ZIP and Word exports
- ✅ Videos in HTML ZIP exports
- ⚠️ Original PDF/document and audio attachments in HTML ZIP are included when retrievable; unavailable attachments are marked
- ⚠️ Word exports contain images only; videos, files, and audio are excluded

## Privacy & Security

- Message capture, caching, and formatting happen locally in your browser
- To recover original PDFs/documents and every album member, the extension reads WhatsApp Web’s own local `model-storage` metadata and decrypted `lru-media-array-buffer-cache` on `web.whatsapp.com`. These reads never leave the device and never modify WhatsApp’s stores
- When an original is no longer in that local cache, the extension may download its encrypted bytes from WhatsApp’s signed CDN URL on `*.whatsapp.net` and decrypt them locally with the message media key; the resulting file is only used for your export and is never uploaded
- API keys are stored on this device in Chrome local storage; browser extension storage is not encrypted, so protect access to your browser profile
- The 50-message AI context, plus up to three recent images for Gemini, is sent only when you explicitly request an AI response
- **What is written to disk (all plaintext, unencrypted)**:
  - Chat text is cached in Chrome `storage.local` (about 2 MB per chat, 8 MB total budget); it can be removed anytime via the floating button's "clear cache" action;
  - Decrypted images/videos needed for exports are written to the `whatsapp-ai-export-media` IndexedDB database on the `web.whatsapp.com` origin (256 MB budget). IndexedDB is same-origin shared, so page-world scripts could in principle read it; the extension **automatically wipes the exported chat's media records as soon as each export finishes** and tells you if that cleanup fails. Loading the full history also stores this media for a later export; records older than 24 hours are removed automatically while WhatsApp Web is open;
  - In rare cases (browser crash mid-export, blocked database upgrade) a few media records may remain; clearing the browser's "Cookies and other site data" removes them entirely.
- No data is sent to servers other than the AI provider you select
- Extension only works on `web.whatsapp.com` for security

## File Structure

```
whatsapp-web-ai/
├── manifest.json          # Extension configuration
├── content.js             # Source for WhatsApp integration and UI
├── media-hook.js          # MAIN-world bridge for decrypted media Blobs and cache responses
├── escape-guard.js        # Gives open dialogs the Esc key before WhatsApp
├── dist/content.js        # Built content script loaded by the manifest (generated by `npm run build`, not committed)
├── scripts/               # Build, package, and media/extraction tests
├── src/cache-policy.mjs   # Pure cache quota and eviction policy
├── src/media-policy.mjs   # Attachment kind, rendition, and filename policy
├── src/message-policy.mjs # Clock parsing, date inference, and message order
├── styles.css             # UI styling
├── popup.html             # Extension popup interface
├── popup.js               # Popup functionality
├── help.html              # In-extension help page (localized via _locales)
├── _locales/
│   ├── en/messages.json    # English UI strings
│   └── zh_CN/messages.json # Chinese (Simplified) UI strings
├── package.json           # Build/test/package commands
├── README.md              # This file
└── README.zh-CN.md        # Chinese version of this file
```

The extension UI (popup, floating button, notifications, settings, and the help page) is localized using Chrome's `chrome.i18n` API and automatically follows your browser's display language (currently English and Chinese are supported).

## Development

### Prerequisites
- Chrome browser
- Basic knowledge of JavaScript/HTML/CSS
- A Gemini or DeepSeek API key for AI-response testing

### Local Development
1. Clone the repository
2. Run `npm install`
3. Make changes to the source files and run `npm run build`
4. Reload the extension in `chrome://extensions/`
5. Test on WhatsApp Web

### Key Components

**content.js**: Main script that:
- Detects WhatsApp messages using CSS selectors
- Extracts conversation data
- Interfaces with Gemini and DeepSeek APIs
- Manages UI interactions

**styles.css**: Provides styling for:
- Floating action button
- Modal dialogs
- Responsive design
- Notification system

## Troubleshooting

### Extension Not Working
- Refresh WhatsApp Web page
- Check if extension is enabled in Chrome
- Verify you're on `web.whatsapp.com`

### AI Responses Not Generating
- Verify API key is correctly entered
- Check internet connection
- Ensure you haven't exceeded API limits

### Messages Not Extracting
- Make sure conversation is fully loaded
- Scroll up to load older messages
- Try refreshing the page

## API Rate Limits

Limits and pricing change over time. Check the current Gemini or DeepSeek documentation for the account and model you selected.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Test thoroughly on WhatsApp Web
5. Submit a pull request

## License

This project is open source and available under the MIT License.

## Disclaimer

This extension is not affiliated with WhatsApp or Meta. It's an independent tool designed to enhance the WhatsApp Web experience through AI integration.

## Support

For issues, suggestions, or questions:
- Open an issue in the GitHub repository
- Check the help.html file for detailed documentation
- Review the troubleshooting section above

---

**Note**: AI response generation requires either a Gemini or DeepSeek API key. Conversation export does not require an API key.
