# WhatsApp Web AI 助手

[English](README.md) | 中文

一个 Chrome 浏览器插件，可以导出 WhatsApp Web 对话，并使用 Google Gemini 或 DeepSeek 生成回复建议。

## 功能特性

- 📤 **按日期范围导出**：选择开始和结束日期，只自动加载所需历史，导出包含可获取的原始 PDF/文档附件、图片、视频、音频及多项相册的 HTML ZIP，或仅含图片的 Word 文档
- 🤖 **AI 回复生成**：使用 Gemini 3.5 Flash 或 DeepSeek V4 生成符合上下文的回复建议
- ⚙️ **自定义系统指令**：通过自定义指令和预设模板个性化 AI 的表现
- ✨ **智能集成**：将 AI 生成的回复直接插入 WhatsApp 消息输入框
- 📋 **复制到剪贴板**：方便地将生成的回复复制到其他地方使用
- 🔒 **注重隐私**：所有消息处理都在浏览器本地完成（AI 生成阶段除外，见下方"隐私与安全"）

## 安装方法

1. **下载或克隆**本仓库到本地。先运行 `npm install` 和 `npm run build` 生成 `dist/` 目录，再加载扩展
2. 打开 **Chrome**，进入 `chrome://extensions/`
3. 打开右上角的 **开发者模式**
4. 点击 **"加载已解压的扩展程序"**，选择本插件所在文件夹
5. 将插件**固定**到工具栏，方便随时使用

## 使用前配置

> AI 回复和设置入口目前暂时隐藏，以下内容待功能恢复后适用。仅导出对话无需任何配置。

1. 从 [Google AI Studio](https://aistudio.google.com/app/apikey) 或 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 获取 API Key：
   - 访问 [Google AI Studio](https://makersuite.google.com/app/apikey)
   - 使用 Google 账号登录
   - 创建一个新的 API Key（有免费额度）

2. **配置插件**：
   - 打开 [WhatsApp Web](https://web.whatsapp.com)
   - 找到右下角的绿色悬浮 AI 按钮
   - 点击按钮，选择"Settings（设置）"
   - 选择 Gemini 或 DeepSeek，输入对应的 API Key 并保存
   - 可选：自定义系统指令，让 AI 回复风格更符合你的需求

## 使用方法

### 导出对话

1. 打开任意一个 WhatsApp 对话
2. 点击悬浮 AI 按钮
3. 选择"Export Conversation（导出对话）"
4. 选择日期范围，默认只导出今天；清空开始日期则导出全部已缓存消息。设置范围后，插件会自动向前加载到开始日期、缓存范围内媒体，并在完成后恢复原阅读位置
5. 选择导出格式：
   - **HTML 归档**会下载包含 `index.html` 和可获取的原始附件的 ZIP，包括收到的 PDF/文档文件、图片、视频、音频及多项相册中的各项内容；无法获取的附件和不完整的相册会在归档中标记
   - **Word 文档**会下载仅包含图片的 `.docx`；视频、文件和音频均不包含

导出文件会同时标明所选日期范围，以及实际命中消息的首尾时间。如果所选起始日期当天没有消息，归档会自然从之后第一条实际消息开始。

**v1.6.8 导出修复**

- 原始附件优先从 WhatsApp Web 自带的本地存储恢复：`model-storage` IndexedDB 元数据确定每个文档（包括你自己发出的 PDF），已解密的 `lru-media-array-buffer-cache` 提供原始字节。预览/直接下载卡片路径仍作为回退方案。
- 相册成员改为读取 WhatsApp 的 `message-association` 关联表，因此即使查看器无法打开或无法退回到第一项，隐藏的 `+N` 成员也会全部导出。查看器回退失败时现在保留已经到达的成员，而不是丢弃整个相册。
- 文档卡片除了 `data-testid` 外，还会通过文件名、图标和 `title` 识别；PDF/DOCX 卡片内的页面缩略图不会再被误导出为图片。缺少稳定 test id 的卡片按文件名和位置匹配。
- ZIP 中的 `attachments.json` 记录实际失败原因、阶段和相册打开尝试；`export-info.json` 包含扩展版本及本次版本摘要。

本地存储路径已在真实 WhatsApp Web 配置中验证：收到的和发出的 PDF、DOCX 以及所有可获取的相册成员均按原始大小恢复，PDF 头部有效。若 WhatsApp 已从其缓存中淘汰原始文件，或未来改变其私有存储结构，附件获取仍属尽力尝试。

**v1.6.9 已淘汰媒体恢复**

- 若原始文件已从 WhatsApp 解密缓存中被淘汰，导出器会使用 `model-storage` 中保存的签名 `deprecatedMms3Url`/`directPath` 下载加密原文件，并用消息的 `mediaKey` 在本地解密（HKDF-SHA256、AES-256-CBC、HMAC-SHA256）。加密哈希、解密后的 SHA-256 和字节数都会与消息记录核对。
- 这样可以把原来完全取不到的媒体恢复出来，包括参考对话里的 24 秒相册视频（3,824,580 字节，24.65 秒，`video/mp4`）。
- CDN 签名链接通常约 30 天有效。链接过期、媒体被删除或 WhatsApp 更改媒体格式时仍可能失败，失败项会写入 `attachments.json`。

**v1.7.0 消息导出修复**

- 正文不再按措辞过滤：含时间、`AM`/`PM` 的消息和表情都会保留，编辑过的消息导出最新文本。
- 修正收发方向，以及纯图片/视频消息的发送者和跨零点日期；同一分钟内的消息保持屏幕顺序。
- 未选择开始日期时直接导出当前缓存；Word 导出加载历史时只抓取图片。
- 旧缓存中已漏掉的消息不会自动恢复，升级后请清除缓存并重新加载历史。

**v1.7.1 导出默认值与菜单状态**

- 开始和结束日期默认都是今天，清空开始日期可导出全部已缓存消息。
- 没有打开聊天时，“导出对话”和“同步完整历史”显示为灰色且不可用。

**v1.7.2 隐藏设置入口**

- 悬浮菜单和弹窗中的设置入口暂时隐藏。设置仅用于 AI 回复，已保存的内容会保留。

**v1.7.3 精简弹窗和帮助页**

- 弹窗和帮助页暂时不再介绍 AI 回复，待功能恢复后重新显示。

**v1.7.4 更新扩展简介**

- 扩展简介改为只介绍导出功能。

**v1.7.5 精简提示**

- 进行中只显示一条进度，结束后只显示一条结果；只有需要处理的问题才会另外提示。
- 修复通知互相重叠、警告看不清，以及同步历史后附件进度提示不消失的问题。

**v1.7.6 ESC 关闭对话框**

- 在导出对话框中按 ESC 只关闭对话框，不再退出当前聊天；对话框打开时，键盘输入也不会进入聊天输入框。

### 生成 AI 回复

> AI 回复和设置入口目前暂时隐藏，以下内容待功能恢复后适用。仅导出对话无需任何配置。

1. 确认已经配置好 API Key
2. 打开任意一个 WhatsApp 对话
3. 点击悬浮 AI 按钮
4. 选择"Generate AI Response（生成 AI 回复）"
5. 等待 AI 分析对话并生成回复
6. 选择复制回复内容，或直接插入到聊天输入框

**重要**：插件只会把生成的文字**填入**输入框，最终点击发送按钮的动作必须由你手动完成，插件本身不会自动发送任何消息。

### 自定义 AI 行为

> AI 回复和设置入口目前暂时隐藏，以下内容待功能恢复后适用。仅导出对话无需任何配置。

1. 点击 AI 按钮，进入"Settings（设置）"
2. 在"System Instructions（系统指令）"输入框中填写自定义指令，例如：
   - "始终使用专业的语气回复"
   - "回复要简洁明了"
   - "扮演客服支持人员的角色"
   - "用西班牙语热情地回复"
3. 也可以使用预设按钮，快速套用常见指令模板
4. 保存设置

AI 会根据这些指令来调整它生成的回复内容。

## 工作原理

插件通过一系列 DOM 选择器从 WhatsApp Web 页面中提取消息：

- **收到的消息**：通过 `.message-in` 这个 CSS 类识别
- **发出的消息**：通过 `.message-out` 这个 CSS 类识别
- **消息内容**：从 `.selectable-text` 元素中提取
- **时间戳**：从消息的元数据中获取
- **群聊发送者**：从消息属性中识别

只有在你主动生成 AI 回复时，最近 50 条已提取消息才会被格式化并发送给当前选择的 AI 服务商。

## 技术细节

### 消息检测
```javascript
// 收到的消息（如 HTML 示例所示）
document.querySelectorAll('.message-in')

// 发出的消息
document.querySelectorAll('.message-out')

// 消息容器
document.querySelectorAll('[data-testid="msg-container"]')
```

### AI 集成
- **模型**：`gemini-3.5-flash`、`deepseek-v4-flash` 或 `deepseek-v4-pro`
- **Temperature**：0.7（创造性与稳定性的平衡）
- **最大 Token 数**：1024
- **上下文**：最近 50 条消息

### 支持情况
- ✅ 文本消息
- ✅ 群聊
- ✅ 单聊
- ✅ 消息时间戳
- ✅ 发送者识别
- ✅ HTML ZIP 支持多项图片/视频相册，并标记不完整的相册
- ✅ HTML ZIP 和 Word 导出中的图片
- ✅ HTML ZIP 导出中的视频
- ⚠️ HTML ZIP 包含可获取的原始 PDF/文档及音频附件，无法获取的附件会标记说明
- ⚠️ Word 导出仅包含图片，不包含视频、文件或音频

## 隐私与安全

- 大部分消息处理（抓取、缓存、格式化）都在浏览器本地完成
- 为恢复原始 PDF/文档和全部相册成员，插件会读取 WhatsApp Web 自带的 `model-storage` 元数据和已解密的 `lru-media-array-buffer-cache`。这些读取仅在本机进行，不会上传，也不会修改 WhatsApp 的本地存储
- 若原始文件已不在本地解密缓存中，插件可能会从 `*.whatsapp.net` 的 WhatsApp 签名 CDN 链接下载其加密字节，并用消息的 media key 在本地解密；恢复出的文件只用于本次导出，不会上传
- **但生成 AI 回复时，最近 50 条消息会发送给所选 AI 服务商；使用 Gemini 时还可能发送最近最多 3 张图片**。这不属于“纯本地处理”，请在用于真实客户对话前评估数据合规要求
- API Key 仅保存在本机的 Chrome `storage.local` 中；扩展存储并未加密，请保护好浏览器用户配置文件
- 对话缓存以明文形式保存在浏览器本地存储中；如果多人共用同一台电脑/同一个浏览器账号，请注意不同客户对话之间可能互相可见
- **本地落盘范围**（均为明文、未加密）：
  - 聊天文本消息缓存于 Chrome `storage.local`（每个聊天约 2MB、总量 8MB 预算），可通过悬浮按钮的"清除缓存"删除；
  - 导出所需的解密图片/视频会写入 `web.whatsapp.com` 源的 IndexedDB 数据库 `whatsapp-ai-export-media`（预算 256MB）。IndexedDB 与页面同源，页面脚本世界理论上可以读取这批数据；插件会在**每次导出结束后自动清空对应聊天的媒体记录**，清理失败时会明确提示。“加载全部历史”也会写入这批媒体供后续导出使用，超过 24 小时未导出的记录会在 WhatsApp Web 打开时自动清除；
  - 极端情况（导出过程中浏览器崩溃、数据库升级被阻塞）可能残留少量媒体记录，可通过浏览器"清除浏览数据 → Cookie 及其他网站数据"彻底删除。
- 插件仅在 `web.whatsapp.com` 域名下生效

## 文件结构

```
whatsapp-web-ai/
├── manifest.json          # 插件配置文件
├── content.js             # WhatsApp 集成与界面的源码
├── media-hook.js          # 用于捕获解密媒体 Blob 和本地缓存响应的 MAIN world 桥
├── escape-guard.js        # 对话框打开时优先接管 ESC 键
├── dist/content.js        # manifest 实际加载的构建产物（由 `npm run build` 生成，不入库）
├── scripts/               # 构建、打包和媒体/提取测试脚本
├── src/cache-policy.mjs   # 纯函数缓存配额与淘汰策略
├── src/media-policy.mjs   # 附件类型、清晰度与文件名策略
├── src/message-policy.mjs # 时间解析、日期推断与消息排序
├── styles.css             # 界面样式
├── popup.html             # 插件弹出窗口界面
├── popup.js               # 弹出窗口逻辑
├── help.html              # 插件内帮助页（通过 _locales 支持中英双语）
├── _locales/
│   ├── en/messages.json    # 英文界面文案
│   └── zh_CN/messages.json # 简体中文界面文案
├── package.json           # 构建、测试和打包命令
├── README.md              # 项目说明（英文）
└── README.zh-CN.md        # 项目说明（中文，本文件）
```

插件界面（弹出窗口、悬浮按钮、通知提示、设置面板、帮助页）都通过 Chrome 的 `chrome.i18n` API 做了本地化，会自动跟随浏览器的显示语言切换（目前支持英文和简体中文）。

## 开发

### 前置条件
- Chrome 浏览器
- 基本的 JavaScript/HTML/CSS 知识
- 用于测试 AI 回复的 Gemini 或 DeepSeek API Key

### 本地开发流程
1. 克隆仓库
2. 运行 `npm install`
3. 修改源代码后运行 `npm run build`
4. 在 `chrome://extensions/` 中重新加载插件
5. 在 WhatsApp Web 上测试

### 核心组件说明

**content.js**：主脚本，负责：
- 使用 CSS 选择器识别 WhatsApp 消息
- 提取对话数据
- 与 Gemini 和 DeepSeek 接口交互
- 管理界面交互

**styles.css**：提供以下样式：
- 悬浮操作按钮
- 弹窗对话框
- 响应式布局
- 通知提示

## 常见问题排查

### 插件不生效
- 刷新 WhatsApp Web 页面
- 检查插件是否在 Chrome 中已启用
- 确认当前访问的是 `web.whatsapp.com`

### AI 回复无法生成
- 确认 API Key 输入正确
- 检查网络连接
- 确认没有超出 API 调用限额

### 消息无法提取
- 确保对话已完全加载
- 如需加载更早的消息，尝试向上滚动
- 尝试刷新页面重试

## API 调用限额

调用限额和价格会随时间变化，请查看当前所选模型对应的 Gemini 或 DeepSeek 官方文档。

## 参与贡献

1. Fork 本仓库
2. 创建功能分支
3. 进行修改
4. 在 WhatsApp Web 上充分测试
5. 提交 Pull Request

## 许可证

本项目开源，基于 MIT 许可证发布。

## 免责声明

本插件与 WhatsApp 或 Meta 官方没有任何关联，是一个独立开发的工具，旨在通过 AI 集成来增强 WhatsApp Web 的使用体验。

## 支持

如遇到问题、有建议或疑问，欢迎：
- 在 GitHub 仓库中提交 issue
- 查看 `help.html` 获取详细文档
- 参考上方的"常见问题排查"部分

---

**提示**：生成 AI 回复需要 Gemini 或 DeepSeek API Key；仅导出对话不需要 API Key。
