/** 欢迎笔记正文。不放 locales 字典：取字典会把整份语言包拖进 Worker bundle。 */
import type { AppLocale } from './types'

export const WELCOME_NOTE_CONTENT: Record<AppLocale, string> = {
  'zh-CN': `---
title: 欢迎使用 Inkstone
tags: [入门, Inkstone]
aliases:
  - 使用指南
---

# 欢迎使用 Inkstone

> [!TIP] 先知道这五件事
> - 这是你的私有 Markdown 笔记本；正文始终是普通文本。
> - 内容会自动保存，断网也能继续写，重新联网后自动补传。
> - 新建、移动、整理和删除等常用操作会先在本地立即生效；保存失败时安全回滚。
> - 笔记顶部标题可以独立编辑，不必与正文第一行相同。
> - MCP 完全可选，并且必须经过账号授权才能读取笔记。

左侧管理笔记，正文支持即时渲染、分栏和阅读三种方式：即时渲染中点击内容即可编辑，分栏在电脑上左右排列、手机上上下排列，阅读模式专注浏览正文。没有专有文档格式，备份里的 \`.md\` 文件可以被任何文本编辑器打开。

## 现在就试试

- [ ] 点击这个复选框，确认勾选状态会保存
  - [ ] 子任务也能精确勾选，不会改错上一行
- [ ] 选中文字，按 \`Ctrl + B\` 加粗
- [ ] 按 \`Ctrl + Shift + P\` 打开命令面板
- [ ] 写一个 \`#标签\`，或点击 [[我的第一篇笔记]] 创建双链笔记
- [ ] 点击笔记顶部标题，把它改成与正文不同的名称
- [ ] 新建一个子文件夹，再把它拖到其他文件夹或同级位置
- [ ] 按住 Alt 点击另一篇笔记，或选择**在侧边打开**，同时处理两篇笔记
- [ ] 在 **设置 → 关于** 把 Inkstone 安装成可离线启动的 PWA
- [ ] 打开 **设置 → MCP** 查看私有 AI 接入方式和权限
- [ ] 在 **设置 → 备份** 添加一个备份目标
- [ ] 给一篇笔记创建带口令的分享

> [!NOTE] 添加备份
> 打开 **设置 → 备份**，添加 WebDAV 或 S3 目标，测试连接后执行一次 **立即备份**。

> [!NOTE] 创建安全分享
> 打开任意笔记右上角的 **分享**，设置访问口令和有效期。受保护分享中的附件也只有通过口令验证后才能访问。

## 常用 Windows 快捷键

| 快捷键 | 作用 |
| --- | --- |
| \`Ctrl + Shift + P\` | 打开命令面板 |
| \`Ctrl + Alt + N\` | 新建笔记 |
| \`Ctrl + Shift + F\` | 全文搜索 |
| \`Ctrl + ,\` | 打开设置 |
| \`Ctrl + \\\` | 切换编辑、分栏和预览 |
| \`Ctrl + S\` | 立即保存；平时会自动保存 |
| \`Ctrl + B / I / E\` | 粗体、斜体、行内代码 |
| \`Ctrl + Alt + 1…6\` | 设置一至六级标题 |
| \`Ctrl + Alt + 0\` | 恢复正文 |
| \`Ctrl + K\` | 在编辑器内插入链接 |
| \`Ctrl + Shift + /\` | 查看完整快捷键 |

## 为什么适合长期使用

:::: tabs
::: tab-item 写作
独立标题、源码编辑、实时预览、双向滚动、专注模式、打字机模式、大纲与版本历史。
:::

::: tab-item 组织
最多 12 层且可拖拽排序的文件夹、正文 \`#标签\`、\`[[双链]]\`、反向链接、关系图谱和中文全文搜索。桌面端可以在侧边再开一篇笔记，每个窗格独立选择编辑、分栏或预览；删除文件夹时会保留并提升子文件夹，直属笔记移到上一级。
:::

::: tab-item 搜索与 AI
命令面板、关键词搜索，以及可选的 Workers AI 语义/混合搜索。每个账号使用独立索引；AI 不可用时自动回退到关键词结果。
:::

::: tab-item 安全与备份
自托管、可安装 PWA、离线可写、多设备同步和冲突副本；可同时备份到多个 WebDAV 或 S3 目标，并导出可读 Markdown、附件与完整结构化数据。
:::
::::

## 私有 MCP（可选）

在 **设置 → MCP** 中，站长可以启用远程 MCP 服务，每个账号再决定是否允许写入或移入回收站：

- Codex、Claude Code 等完整 MCP 客户端通过带 PKCE 的 OAuth 2.1 授权；可以随时撤销单个或全部客户端。
- 脚本或不支持 OAuth 的精简客户端可以使用 \`ink_...\` API Key。Key 只显示一次，服务端只保存哈希，也可以随时撤销。
- MCP 可以搜索、分段读取、查看大纲/文件夹/标签/链接，并在明确授权后安全创建、编辑、整理、移入回收站或恢复笔记；永久删除始终不可用。
- 配置 Workers AI 后可以建立按账号隔离的语义索引，并把语义结果与关键词结果合并。索引可重建或清空，正文变化会在后台更新。

> [!WARNING] 连接外部 AI 前先确认隐私政策
> Inkstone 会隔离账号并校验权限，但已授权客户端实际读取到的内容，之后仍由该客户端处理。

## Markdown 速查

每个示例标题下面，左侧是**实际效果**，右侧是可以直接复制的**对应源码**。

### 行内样式

| 实际效果 | 对应源码 |
| --- | --- |
| **粗体** | \`**粗体**\` |
| *斜体* | \`*斜体*\` |
| ~~删除线~~ | \`~~删除线~~\` |
| ==高亮== | \`==高亮==\` |
| \`行内代码\` | \`\` \`行内代码\` \`\` |

### 链接、图片与笔记关系

~~~~md-example title="普通链接"
[打开示例网站](https://example.com)
~~~~

~~~~md-example title="图片"
![Inkstone 项目 Logo](/inkstone-logo.svg "Inkstone 项目 Logo")
~~~~

~~~~md-example title="双链"
[[我的第一篇笔记|打开或创建笔记]] · [[欢迎使用 Inkstone#Markdown 速查|跳到本节]]
~~~~

~~~~md-example title="块 ID 与块引用"
这是一段可以被精确定位的内容。 ^markdown-demo

点击 [[#^markdown-demo]] 可以跳回上面这段。
~~~~

~~~~md-example title="笔记嵌入"
这段内容会在下方被再次嵌入。 ^embed-demo

![[#^embed-demo|嵌入结果]]
~~~~

~~~~md-example title="脚注"
这句话带有一条补充说明。[^markdown-footnote]

[^markdown-footnote]: 这是脚注的实际内容；点击编号可以在正文与脚注之间跳转。
~~~~

Obsidian 注释不会出现在预览中：\`%% 单行注释 %%\`；多行内容可用单独的 \`%%\` 标记包围。

### 公式与图表

~~~~md-example title="公式"
行内公式：$E = mc^2$

$$
a^2 + b^2 = c^2
$$
~~~~

~~~~md-example title="Mermaid 图表"
\`\`\`mermaid
flowchart LR
  A[Markdown 源码] --> B[实时预览]
\`\`\`
~~~~

### 现代块级扩展

~~~~md-example title="Obsidian Callout"
> [!NOTE]- 默认折叠并使用自定义标题
> 这里可以放说明、任务、列表或其他 Markdown 内容。
>
> > [!TIP]+ 默认展开的嵌套 Callout
> > 嵌套 Callout 使用相同语法。
~~~~

~~~~md-example title="折叠内容"
::: details [点击展开]
这里的内容会在展开折叠块后显示。
:::
~~~~

~~~~md-example title="标签页"
:::: tabs
::: tab-item 第一个标签
这是第一个标签页的内容。
:::

::: tab-item 第二个标签
这是第二个标签页的内容。
:::
::::
~~~~

~~~~md-example title="带标题、行号和高亮的代码块"
\`\`\`ts title="hello.ts" line-numbers {2}
const name = 'Inkstone'
console.log(\`Hello, \${name}!\`)
\`\`\`
~~~~

## 保存、同步与恢复

内容会自动保存并同步到其他设备；断网时可以继续编辑，重新联网后会按顺序补传。普通操作会先在本地立即显示，后台保存失败才回滚；过期的同步结果不会覆盖更新的本地状态。

在 **设置 → 关于** 可以安装 PWA。新版本会先提示再刷新，并在刷新前提交待保存的笔记；只有站长会收到部署版本更新提醒。现有数据库升级会自动执行带版本号、可重复安全运行的迁移，但更新自托管实例前仍应保留最新备份。

在 **设置 → 备份** 中可添加多个 WebDAV/S3 目标并设置自动计划；在 **设置 → 数据** 中可导入或导出 \`.md\`、\`.zip\` 和完整 JSON。

> [!WARNING] 备份不是同步
> 建议至少使用两个不同服务商保存备份，并偶尔实际恢复一次，确认它真的可用。

## 最后

按 \`Ctrl + ,\` 可以修改界面语言、主题、排版、编辑器、同步和备份。读到这里，你已经知道使用 Inkstone 所需的一切；可以保留这篇速查，也可以放心删除它，开始写自己的内容。 #入门
`,
  'en-US': `---
title: Welcome to Inkstone
tags: [getting-started, Inkstone]
aliases:
  - User guide
---

# Welcome to Inkstone

> [!TIP] Five things to know first
> - This is your private Markdown notebook; note bodies always remain plain text.
> - Content saves automatically, remains editable offline, and uploads after reconnection.
> - Common create, move, organize, and delete actions take effect locally first and roll back safely if persistence fails.
> - The title at the top of a note is independently editable and does not have to match the first body line.
> - MCP is entirely optional and requires account authorization before it can read notes.

Organize notes on the left. Choose live preview to edit content in place, split view for source and preview side by side on desktop and stacked on mobile, or reading mode to browse the rendered document. There is no proprietary document format: every \`.md\` file in a backup opens in any text editor.

## Try these now

- [ ] Click this checkbox and see its state saved
  - [ ] Nested tasks update their exact source line too
- [ ] Select text and press \`Ctrl + B\` to make it bold
- [ ] Press \`Ctrl + Shift + P\` to open the command palette
- [ ] Add a \`#tag\`, or click [[My first note]] to create a linked note
- [ ] Click the title above this note and give it a name different from the body
- [ ] Create a subfolder, then drag it into another folder or sibling position
- [ ] Alt-click another note, or choose **Open to side**, to work with two notes at once
- [ ] Install Inkstone as an offline-capable PWA under **Settings → About**
- [ ] Open **Settings → MCP** to review private AI connections and permissions
- [ ] Add a backup target under **Settings → Backup**
- [ ] Create a password-protected share for a note

> [!NOTE] Add a backup
> Open **Settings → Backup**, add a WebDAV or S3 target, test the connection, and run one **Back up now**.

> [!NOTE] Create a secure share
> Open **Share** from any note, then set an access password and expiration. Attachments in a protected share are available only after password verification.

## Essential Windows shortcuts

| Shortcut | Action |
| --- | --- |
| \`Ctrl + Shift + P\` | Open the command palette |
| \`Ctrl + Alt + N\` | Create a note |
| \`Ctrl + Shift + F\` | Search all notes |
| \`Ctrl + ,\` | Open settings |
| \`Ctrl + \\\` | Cycle editor, split, and preview layouts |
| \`Ctrl + S\` | Save now; normal edits save automatically |
| \`Ctrl + B / I / E\` | Bold, italic, and inline code |
| \`Ctrl + Alt + 1…6\` | Set heading levels one through six |
| \`Ctrl + Alt + 0\` | Restore body text |
| \`Ctrl + K\` | Insert a link in the editor |
| \`Ctrl + Shift + /\` | Show every shortcut |

## Why it works for long-term notes

:::: tabs
::: tab-item Writing
Independent titles, source editing, live preview, synchronized scrolling, focus and typewriter modes, an outline, and version history.
:::

::: tab-item Organization
Twelve levels of drag-sortable folders, inline \`#tags\`, \`[[wiki links]]\`, backlinks, a graph, and full-text search. On desktop, open a second note to the side and choose edit, split, or preview independently in each active group. Deleting a folder promotes its children and moves direct notes to the parent.
:::

::: tab-item Search & AI
Keyboard command-palette navigation, keyword search, and optional Workers AI semantic/hybrid search. Every account has a separate index, with automatic keyword fallback when AI is unavailable.
:::

::: tab-item Safety & backup
Self-hosting, an installable PWA, offline editing, multi-device sync, and conflict copies. Back up to several WebDAV or S3 targets and export readable Markdown, attachments, and complete structured data.
:::
::::

## Private MCP (optional)

Under **Settings → MCP**, the owner can enable the remote MCP service and each account can separately decide whether to allow writes or moves to trash:

- Full MCP clients such as Codex and Claude Code authorize through OAuth 2.1 with PKCE. You can revoke one client or every grant at any time.
- Scripts and minimal clients without OAuth can use an \`ink_...\` API key. A key is shown once, stored only as a hash, and can be revoked at any time.
- MCP can search, read bounded ranges, inspect outlines/folders/tags/links, and—with explicit permission—safely create, edit, organize, trash, or restore notes. Permanent purge is never exposed.
- With Workers AI configured, Inkstone builds a per-account semantic index and combines semantic and keyword results. The index can be rebuilt or cleared, and content changes are indexed in the background.

> [!WARNING] Check an external AI client's privacy policy before connecting
> Inkstone isolates accounts and enforces permissions, but content an authorized client actually reads is then processed by that client.

## Markdown quick reference

Under each example title, the **rendered result** is on the left and the **copyable source** is on the right.

### Inline styles

| Rendered result | Source |
| --- | --- |
| **Bold** | \`**Bold**\` |
| *Italic* | \`*Italic*\` |
| ~~Strikethrough~~ | \`~~Strikethrough~~\` |
| ==Highlight== | \`==Highlight==\` |
| \`Inline code\` | \`\` \`Inline code\` \`\` |

### Links, images, and note relationships

~~~~md-example title="Link"
[Open the example site](https://example.com)
~~~~

~~~~md-example title="Image"
![Inkstone project logo](/inkstone-logo.svg "Inkstone project logo")
~~~~

~~~~md-example title="Wiki links"
[[My first note|Open or create a note]] · [[Welcome to Inkstone#Markdown quick reference|Jump to this section]]
~~~~

~~~~md-example title="Block ID and reference"
This content can be addressed precisely. ^markdown-demo

Click [[#^markdown-demo]] to return to it.
~~~~

~~~~md-example title="Note embed"
This content is embedded again below. ^embed-demo

![[#^embed-demo|Embedded result]]
~~~~

~~~~md-example title="Footnote"
This sentence has an additional note.[^markdown-footnote]

[^markdown-footnote]: This is the rendered footnote. Use its links to move between the reference and definition.
~~~~

Obsidian comments are hidden in preview: \`%% one line %%\`, or place \`%%\` markers around multiple lines.

### Math and diagrams

~~~~md-example title="Math"
Inline math: $E = mc^2$

$$
a^2 + b^2 = c^2
$$
~~~~

~~~~md-example title="Mermaid diagram"
\`\`\`mermaid
flowchart LR
  A[Markdown source] --> B[Live preview]
\`\`\`
~~~~

### Modern block extensions

~~~~md-example title="Obsidian callout"
> [!NOTE]- Folded callout with a custom title
> Put explanations, tasks, lists, or other Markdown here.
>
> > [!TIP]+ Expanded nested callout
> > Nested callouts use the same syntax.
~~~~

~~~~md-example title="Folded details block"
::: details [Click to expand]
This content is hidden until the details block is opened.
:::
~~~~

~~~~md-example title="Tabs"
:::: tabs
::: tab-item First tab
This is the first tab panel.
:::

::: tab-item Second tab
This is the second tab panel.
:::
::::
~~~~

~~~~md-example title="Code block with a title, line numbers, and highlighting"
\`\`\`ts title="hello.ts" line-numbers {2}
const name = 'Inkstone'
console.log(\`Hello, \${name}!\`)
\`\`\`
~~~~

## Saving, syncing, and recovery

Changes save automatically and sync to your other devices. You can keep editing offline, and queued writes replay in order after reconnection. Everyday actions appear locally first and roll back only if background persistence fails; stale sync responses cannot overwrite newer local state.

Install the PWA under **Settings → About**. Application updates wait for confirmation and flush pending note writes before refreshing; only the owner receives deployment-version reminders. Existing databases upgrade through versioned, idempotent migrations, but keep a current backup before updating a self-hosted deployment.

Add several WebDAV/S3 destinations and a schedule under **Settings → Backup**. Import or export \`.md\`, \`.zip\`, and complete JSON archives under **Settings → Data**.

> [!WARNING] Backup is not sync
> Keep backups with at least two independent providers, and occasionally perform a real restore to prove they work.

## You are ready

Press \`Ctrl + ,\` to change the interface language, theme, typography, editor, sync, or backup settings. You now know everything needed to use Inkstone. Keep this note as a reference or delete it and start writing. #getting-started
`,
}
