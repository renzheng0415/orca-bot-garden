# Bot Garden — Orca Plugin

A handcrafted **papercraft diorama garden** for your [Orca](https://onorca.dev) sidebar. Watch your Bots and their conversations move across **four sunlit zones in one continuous scene**, instead of clicking through folders wondering who finished or what needs your review.

![Bot Garden cover](./assets/cover.jpg)

[中文说明](#中文说明)

## Why Bot Garden?

When you run several Bots in parallel—each with 2–4 concurrent conversations—it is easy to lose track of which chat just finished, which one you already glanced at, and who is still busy. **Bot Garden** replaces rigid kanban cards and stressful office cubicles with one calm, sunlit pop-up village park:

- **Four Zones on One Canvas**
  - **Top-Left · To Review**: Unread finished conversations and `Needs you` decisions walk up to the pavilion and wave an envelope until you check them.
  - **Top-Right · Reviewed Memo**: Clicking a review character (or opening the chat directly in Orca's left sidebar!) automatically walks it over to the cherry-blossom bench—clearing your unread queue while keeping it handy if you want to follow up. After 45s away or 3m idle, it automatically strolls back down to the picnic lawn.
  - **Center · Workshop**: Actively running conversations (and dispatched sub-workers) bustle in the sunlit cottage courtyard with live elapsed time and fluttering paper sparks.
  - **Bottom · Picnic Lawn**: Truly idle Bots relax on the checkered picnic blanket beside a paper ginger cat—click any character to open its Home chat and assign new work.
- **Conversation-Level Tracking**: One Bot can simultaneously work on Chat A in the Workshop while Chat B waits for your review at the pavilion.
- **Animated Cross-Zone Walking**: Characters smoothly turn and walk across the garden footpaths with paper-step dust puffs whenever a conversation finishes, gets read, or returns to rest.
- **1-Click Exact Conversation Jump**: Clicking any character switches Orca straight to that Bot's exact conversation tab (`orca bot chats open --focus`).
- **Auto Bilingual UI & Theme**: Automatically follows Orca's English / Chinese locale and Light / Dark themes, with optional procedural paper-flip foley (`🔇 / 🔊`).
- **Local-First & Zero Tracking**: No external network calls, no telemetry, no AI API calls.

## Screenshots

| Garden View (4 Zones + Walking Standees) | Conversation Details & Quick Archive |
| --- | --- |
| ![Bot Garden main view](./assets/screenshot-garden.jpg) | ![Bot Garden details view](./assets/screenshot-details.jpg) |

## Install

Requires **Orca 1.4.259 or newer**.

### From Orca Plugin Directory

Open Orca **Settings → Plugins**, search for **Bot Garden**, and click **Install**.

### From CLI

```bash
orca plugin install renzheng0415/orca-bot-garden
# Review requested permissions and re-run with the --approve fingerprint Orca prints:
orca plugin install renzheng0415/orca-bot-garden --approve <fingerprint>
orca plugin open renzheng0415.bot-garden
```

## Permissions

- `workspace:read` / `agent:read`: Read live Bot workspaces, active conversations, and unread states.
- `workspace:write`: Jump directly to the selected Bot's workspace and exact conversation tab on click.
- `storage:own`: Persist per-conversation review / viewed states locally across restarts.

---

## 中文说明

**Bot Garden** 是一款手工立体折纸画风的 [Orca](https://onorca.dev) 右侧边栏动画插件。告别压抑的办公室和密密麻麻的卡片看板，把你所有的 Bot 放进**同一张阳光立体折纸花园**里：

- **四区同画，一屏看清**：
  - **左上 · 待审阅亭**：后台刚干完活、你还没点开看的新回复（以及需要拍板的事项），纸片小人会自动走上凉亭举牌等你；
  - **右上 · 已看备忘坪**：点开看过但暂时没下一步动作的对话（不论是点右边小人，还是直接从左侧 Orca 点进对话看完），小人都会自动走去樱花长椅歇脚，不再赖在「待审阅」挡视线；切走 45 秒或静置 3 分钟没新动作后，小人会自动走回草坪摸鱼；
  - **中区 · 热火工坊**：正在运行中的对话与子助手，在木屋风车庭院里飘着小纸屑奋力干活；
  - **底区 · 阳光草坪**：完全空闲的 Bot 在野餐布和小橘猫旁晒太阳喝咖啡，点一下立刻叫醒派新活。
- **按「具体对话」独立追踪**：同一个 Bot 开了多条并行对话互不干扰，干完哪条哪条就去排队，点击小人一键直跳那条具体对话。
- **真实跨区走动 + 翻纸轻音效**：状态切换时小人会摇摇晃晃沿花园石板路走过去，右上角可一键开关翻纸轻音效。
- **新 Bot 自动入园**：在 Orca 新建 Bot 后自动同步出现，并按岗位关键词自动匹配对应折纸立牌形象。

## License

MIT
