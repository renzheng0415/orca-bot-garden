import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, sep } from 'node:path'

const STORE_KEY = 'bot-garden-store-v1'
const POLL_MS = 6_000
const DEBOUNCE_MS = 350
const BOOTSTRAP_RECENT_MS = 4 * 60 * 60 * 1000
const VIEWED_EXPIRE_MS = 3 * 60 * 1000
const VIEWED_AWAY_EXPIRE_MS = 45 * 1000
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000

function resolvePluginKey() {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    const parts = dir.split(sep).filter(Boolean)
    const idx = parts.lastIndexOf('plugins')
    if (idx >= 0 && parts[idx + 1]) {
      return parts[idx + 1]
    }
  } catch {
    // fallback below
  }
  return 'renzheng0415.bot-garden'
}

function findOrcaBin() {
  const isWin = process.platform === 'win32'
  const candidates = [
    process.env.ORCA_CLI_COMMAND,
    ...(isWin
      ? [
          `${process.env.LOCALAPPDATA || ''}\\Programs\\Orca\\resources\\bin\\orca.exe`,
          'orca.exe'
        ]
      : [
          '/Applications/Orca.app/Contents/Resources/bin/orca',
          `${process.env.HOME || ''}/Applications/Orca.app/Contents/Resources/bin/orca`,
          '/usr/local/bin/orca',
          '/opt/homebrew/bin/orca'
        ]),
    'orca'
  ].filter(Boolean)
  for (const c of candidates) {
    if (c === 'orca' || c === 'orca.exe' || existsSync(c)) return c
  }
  return 'orca'
}

const ORCA_BIN = findOrcaBin()
const PLUGIN_KEY = resolvePluginKey()

function buildEnv() {
  if (process.platform === 'win32') return { ...process.env }
  return {
    ...process.env,
    PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`
  }
}

function runOrcaJson(args, timeoutMs = 12_000) {
  return new Promise((resolve, reject) => {
    execFile(
      ORCA_BIN,
      args,
      { env: buildEnv(), timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || String(err)).trim()))
          return
        }
        const txt = (stdout || '').trim()
        if (!txt) {
          resolve({})
          return
        }
        try {
          const parsed = JSON.parse(txt)
          resolve(parsed?.result ?? parsed)
        } catch {
          reject(new Error(`Invalid JSON from orca ${args.join(' ')}`))
        }
      }
    )
  })
}

function hashText(text) {
  const input = (text || '').trim()
  let h = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `${input.length}:${(h >>> 0).toString(36)}`
}

function cleanText(raw, maxLen = 120) {
  if (typeof raw !== 'string') return ''
  let s = raw
    .replace(/\[Orca rules update:[\s\S]*/gi, ' ')
    .replace(/Orca restarted\.[\s\S]*/gi, ' ')
    .replace(/\[Orca:[\s\S]*?\]\s*(?:<<<[\s\S]*?>>>)?/g, ' ')
    .replace(/\[Your SOUL\.md[\s\S]*?(?=\n\n|$)/g, ' ')
    .replace(/\[Your MEMORY\.md[\s\S]*?>>>/g, ' ')
    .replace(/────\s*From:[\s\S]*?────/g, ' ')
    .replace(/ORCA_SESSION_ID=\S+/g, ' ')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/```[\s\S]*$/g, ' [code] ')
    .replace(/\[([^\]]+)\]\([^)\n]*\)/g, '$1')
    .replace(/file:\/\/\/\S+/gi, '')
    .replace(/https?:\/\/\S+/gi, ' [link] ')
    .replace(/[#>*_`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length > maxLen) s = `${s.slice(0, maxLen).trimEnd()}…`
  return s
}

function deriveChatTitle(chatTitle, prompt, isHome) {
  let t = (chatTitle || '').trim()
  t = t.replace(/^Subject:\s*/i, '').replace(/^Re:\s*/i, '').trim()
  if (t && t.toLowerCase() !== 'home') {
    return t.length > 22 ? `${t.slice(0, 22)}…` : t
  }
  const cleanPrompt = cleanText(prompt, 20)
  if (cleanPrompt) return cleanPrompt
  return isHome ? 'Home' : 'Untitled'
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || !raw.records || typeof raw.records !== 'object') {
    return { version: 1, bootstrapped: false, records: {} }
  }
  return {
    version: 1,
    bootstrapped: Boolean(raw.bootstrapped),
    records: { ...raw.records }
  }
}

const SLACK_MOODS = ['coffee', 'nap', 'book', 'music']
function pickMood(botName) {
  let sum = 0
  for (let i = 0; i < botName.length; i += 1) sum += botName.charCodeAt(i)
  return SLACK_MOODS[sum % SLACK_MOODS.length]
}

let stopActive = null

export default function activate(orca) {
  let store = { version: 1, bootstrapped: false, records: {} }
  let storeLoaded = false
  let lastSnapshot = null
  let refreshPromise = null
  let debounceTimer = null
  let pollTimer = null
  let itemsCacheAt = 0
  const cachedItemsByBot = new Map()
  const subs = []

  async function ensureStore() {
    if (storeLoaded) return store
    try {
      const saved = await orca.storage.get(STORE_KEY)
      const parsed = typeof saved === 'string' ? JSON.parse(saved) : saved
      store = normalizeStore(parsed)
    } catch {
      store = { version: 1, bootstrapped: false, records: {} }
    }
    storeLoaded = true
    return store
  }

  async function saveStore() {
    try {
      await orca.storage.set(STORE_KEY, JSON.stringify(store))
    } catch (err) {
      orca.log(`saveStore failed: ${String(err)}`)
    }
  }

  async function updateStatusBar(snap) {
    try {
      const { review, viewed, working } = snap.counts
      const isZh = String(orca?.locale || process.env.LANG || '').toLowerCase().startsWith('zh')
      let text = 'Bot Garden'
      let tone = 'default'
      if (review > 0 && working > 0) {
        text = isZh ? `待阅 ${review} · 干活 ${working}` : `Review ${review} · Active ${working}`
        tone = 'warning'
      } else if (review > 0) {
        text = isZh ? `待阅 ${review}` : `Review ${review}`
        tone = 'warning'
      } else if (working > 0) {
        text = isZh ? `干活 ${working}` : `Active ${working}`
        tone = 'accent'
      } else if (viewed > 0) {
        text = isZh ? `已看 ${viewed}` : `Viewed ${viewed}`
      }
      await orca.host.call('statusBar.update', {
        id: 'bot-garden-status',
        text,
        icon: 'bot',
        tone,
        tooltip: isZh
          ? `Bot Garden · 待审阅 ${review} · 已看 ${viewed} · 干活 ${working} · 摸鱼 ${snap.counts.idleBots}`
          : `Bot Garden · Review ${review} · Viewed ${viewed} · Working ${working} · Idle ${snap.counts.idleBots}`,
        visible: true
      })
    } catch {
      // ignore optional fields
    }
  }

  async function collectSnapshot() {
    await ensureStore()
    const now = Date.now()

    const [wsHostRes, botsRes, psRes] = await Promise.all([
      orca.host.call('workspace.list', { includeStatus: true }).catch(() => null),
      runOrcaJson(['bot', 'list', '--json']).catch(() => ({ bots: [] })),
      runOrcaJson(['worktree', 'ps', '--json', '--limit', '400']).catch(() => ({ worktrees: [] }))
    ])

    const bots = Array.isArray(botsRes?.bots) ? botsRes.bots : []
    const worktrees = Array.isArray(psRes?.worktrees) ? psRes.worktrees : []

    const botWorktreeMap = new Map()
    const botSubWorkers = new Map()
    // Map active non-bot worktree agents by normalized taskTitle so dispatched workers link directly to their workspace!
    const workingWorkspaceByTitle = new Map()
    let activeWorkspaceId = null
    let activeBotName = null

    const hostWsList = Array.isArray(wsHostRes)
      ? wsHostRes
      : Array.isArray(wsHostRes?.workspaces)
        ? wsHostRes.workspaces
        : []
    for (const hw of hostWsList) {
      if (hw?.isActive || hw?.active) {
        activeWorkspaceId = hw.workspaceId || hw.worktreeId || hw.id || null
      }
    }

    for (const w of worktrees) {
      if (w.isActive) {
        activeWorkspaceId = w.worktreeId || activeWorkspaceId
        if (w.bot) activeBotName = w.bot
      }
      if (Array.isArray(w.agents)) {
        for (const a of w.agents) {
          if (a?.taskTitle && (a.state === 'working' || a.mainAgent?.state === 'working')) {
            workingWorkspaceByTitle.set(String(a.taskTitle).trim(), {
              workspaceId: w.worktreeId,
              agentType: a.agentType || 'worker',
              startedAt: Number(a.mainAgent?.stateStartedAt || a.stateStartedAt || a.updatedAt || now)
            })
          }
        }
      }
      if (w.bot && w.botHome) {
        botWorktreeMap.set(w.bot, w)
      } else if (w.bot && !w.botHome && !w.isArchived) {
        const isWorking =
          w.status === 'working' || (Array.isArray(w.agents) && w.agents.some((a) => a.state === 'working'))
        if (isWorking) {
          const list = botSubWorkers.get(w.bot) || []
          const firstAgent = Array.isArray(w.agents) ? w.agents[0] : null
          list.push({
            workspaceId: w.worktreeId,
            name: w.displayName || w.branch || w.repo || 'Sub-worker',
            status: 'working',
            agentType: firstAgent?.agentType || 'worker',
            summary: cleanText(firstAgent?.prompt || w.comment || w.branch || '', 48)
          })
          botSubWorkers.set(w.bot, list)
        }
      }
    }

    const shouldFetchItems = now - itemsCacheAt > 10_000 || cachedItemsByBot.size === 0
    const perBotExtra = await Promise.all(
      bots.map(async (b) => {
        const chatsP = runOrcaJson(['bot', 'chats', '--bot', b.name, '--json']).catch(() => ({ chats: [] }))
        const itemsP = shouldFetchItems
          ? runOrcaJson(['bot', 'item', 'list', '--bot', b.name, '--json']).catch(() => ({ items: [] }))
          : Promise.resolve(null)
        const [chatsRes, itemsRes] = await Promise.all([chatsP, itemsP])
        if (itemsRes !== null) {
          const arr = Array.isArray(itemsRes?.items) ? itemsRes.items : Array.isArray(itemsRes) ? itemsRes : []
          cachedItemsByBot.set(b.name, arr)
        }
        return {
          botName: b.name,
          chats: Array.isArray(chatsRes?.chats) ? chatsRes.chats : [],
          items: cachedItemsByBot.get(b.name) || []
        }
      })
    )
    if (shouldFetchItems) itemsCacheAt = now

    const chatsByBot = new Map()
    const itemsByBot = new Map()
    for (const row of perBotExtra) {
      chatsByBot.set(row.botName, row.chats)
      itemsByBot.set(row.botName, row.items)
    }

    const reviewQueue = []
    const viewedBench = []
    const workingDesk = []
    const idleLounge = []
    const recentCleared = []
    const seenKeys = new Set()
    let storeDirty = false

    for (const b of bots) {
      const botName = b.name
      const wt = botWorktreeMap.get(botName)
      const workspaceId = wt?.worktreeId || null
      const liveAgents = Array.isArray(wt?.agents) ? wt.agents : []
      const liveBySid = new Map()
      for (const a of liveAgents) {
        if (a?.orcaSessionId) liveBySid.set(a.orcaSessionId, a)
      }

      const rawChats = (chatsByBot.get(botName) || []).filter((c) => !c.closed)
      const chatById = new Map()
      for (const c of rawChats) {
        if (c?.id) chatById.set(c.id, c)
      }
      for (const a of liveAgents) {
        if (a?.orcaSessionId && !chatById.has(a.orcaSessionId)) {
          chatById.set(a.orcaSessionId, {
            id: a.orcaSessionId,
            title: a.taskTitle || a.displayName || 'New chat',
            lastActivityAt: a.updatedAt || now,
            lastAsked: a.prompt || '',
            lastSaid: a.lastAssistantMessage || null,
            home: false
          })
        }
      }

      let botActivePresence = 0
      let homeChatId = null
      let botLatestActivity = wt?.lastActivityAt || 0
      const subsForBot = botSubWorkers.get(botName) || []
      let attachedSubs = false

      const openItems = itemsByBot.get(botName) || []
      // Track live dispatched workers from open items (per chat + fallback bot-level)
      const activeDispatchesByChat = new Map()
      const unattachedItemDispatches = []

      for (const it of openItems) {
        const st = String(it?.status || '').toLowerCase()
        const itemChatId = it?.chat?.id || it?.chatId || it?.chat_id || null

        // Collect any actively working dispatched workers linked to this item!
        const links = Array.isArray(it?.links) ? it.links : []
        for (const lk of links) {
          const lkState = String(lk?.state || '').toLowerCase()
          if (lk?.kind === 'dispatch' && (lkState === 'working' || lkState === 'running')) {
            const matchedWt = lk?.title ? workingWorkspaceByTitle.get(String(lk.title).trim()) : null
            const subInfo = {
              workspaceId: matchedWt?.workspaceId || workspaceId,
              name: cleanText(it?.title || lk?.title || 'Sub-worker', 30),
              status: 'working',
              agentType: lk?.agent || matchedWt?.agentType || 'worker',
              summary: cleanText(lk?.title || it?.description || '', 60),
              startedAt: Number(lk?.startedAt || matchedWt?.startedAt || now),
              itemTitle: cleanText(it?.title || '', 26)
            }
            if (itemChatId) {
              const arr = activeDispatchesByChat.get(itemChatId) || []
              arr.push(subInfo)
              activeDispatchesByChat.set(itemChatId, arr)
            } else {
              unattachedItemDispatches.push(subInfo)
            }
          }
        }

        if (st === 'needs-you' || st === 'needs_you') {
          const question = cleanText(it?.question?.text || it?.ask || it?.lastComment || it?.title || '', 120)
          reviewQueue.push({
            key: `item:${botName}:${it.number ?? it.id}`,
            kind: 'item',
            botName,
            chatId: itemChatId,
            workspaceId,
            chatTitle: cleanText(it?.title || 'Needs decision', 24),
            reason: 'needs_decision',
            summary: question || cleanText(it?.description || '', 120),
            reviewSinceAt: Number(it?.updatedAt || it?.createdAt || now),
            agentType: b.agent || 'agent',
            isActiveChat: false
          })
          botActivePresence += 1
        }
      }

      const allChats = [...chatById.values()].sort((a, c) => (c.lastActivityAt || 0) - (a.lastActivityAt || 0))
      let bootstrapSeededForBot = false

      for (const chat of allChats) {
        const chatId = chat.id
        if (chat.home && !homeChatId) homeChatId = chatId
        const live = liveBySid.get(chatId) || null
        const updatedAt = Math.max(Number(chat.lastActivityAt || 0), Number(live?.updatedAt || 0))
        if (updatedAt > botLatestActivity) botLatestActivity = updatedAt

        const promptRaw = live?.prompt || chat.lastAsked || ''
        const replyRaw = live?.lastAssistantMessage || chat.lastSaid || ''
        const promptClean = cleanText(promptRaw, 110)
        const replyClean = cleanText(replyRaw, 150)
        const replyHash = hashText(replyRaw)
        const promptHash = hashText(promptRaw)

        const chatDispatches = activeDispatchesByChat.get(chatId) || []
        const hasLiveDispatch = chatDispatches.length > 0
        const childrenRunning =
          Array.isArray(live?.children) && live.children.some((ch) => ch?.state === 'working' || ch?.status === 'working')
        const rawLiveState = String(live?.state || live?.mainAgent?.state || live?.activity?.status || '').toLowerCase()
        let rawState = 'idle'
        if (rawLiveState === 'working' || childrenRunning || hasLiveDispatch) {
          rawState = 'working'
        } else if (rawLiveState === 'needs_permission' || rawLiveState === 'waiting') {
          rawState = 'needs_permission'
        } else if (replyClean.length > 0) {
          rawState = 'done'
        }

        const key = `${botName}::${chatId}`
        seenKeys.add(key)
        const prev = store.records[key]
        const hasLiveActivity = Boolean(live && live.activity && typeof live.activity.unread === 'boolean')
        const unreadFlag = Boolean(live?.activity?.unread)
        const isCurrentlyActiveWorkspace = Boolean(workspaceId && workspaceId === activeWorkspaceId)
        const isSelfCurrentHome = Boolean(chat.self)

        let nextBucket = prev?.bucket || 'cleared'
        let nextReason = prev?.reason || null
        let nextAckHash = prev?.acknowledgedReplyHash ?? null
        let nextReviewSince = prev?.reviewSinceAt ?? null
        let nextViewedAt = prev?.viewedAt ?? null
        let nextPinnedReview = Boolean(prev?.pinnedReview)

        if (!store.bootstrapped || !prev) {
          if (rawState === 'working') {
            nextBucket = 'working'
            nextReason = null
            nextViewedAt = null
            nextPinnedReview = false
          } else if (rawState === 'needs_permission') {
            nextBucket = 'review'
            nextReason = 'needs_decision'
            nextReviewSince = updatedAt || now
          } else if (rawState === 'done') {
            const isRecent = updatedAt > 0 && now - updatedAt <= BOOTSTRAP_RECENT_MS
            const shouldSeedReview =
              unreadFlag || (!hasLiveActivity && isRecent && !bootstrapSeededForBot && !isSelfCurrentHome)
            if (shouldSeedReview) {
              nextBucket = 'review'
              nextReason = 'completed_unread'
              nextReviewSince = updatedAt || now
              bootstrapSeededForBot = true
            } else {
              nextBucket = 'cleared'
              nextAckHash = replyHash
            }
          } else {
            nextBucket = 'cleared'
          }
          storeDirty = true
        } else {
          if (rawState === 'working') {
            if (prev.bucket !== 'working' || prev.lastRawState !== 'working') storeDirty = true
            nextBucket = 'working'
            nextReason = null
            nextReviewSince = null
            nextViewedAt = null
            nextPinnedReview = false
          } else if (rawState === 'needs_permission') {
            if (prev.bucket !== 'review' || prev.reason !== 'needs_decision') {
              nextReviewSince = now
              storeDirty = true
            }
            nextBucket = 'review'
            nextReason = 'needs_decision'
            nextViewedAt = null
          } else if (rawState === 'done') {
            const justFinishedWorking = prev.lastRawState === 'working' || prev.bucket === 'working'
            const replyChanged = replyHash !== prev.lastReplyHash && replyHash !== prev.acknowledgedReplyHash
            const newlyUnread = unreadFlag && replyHash !== prev.acknowledgedReplyHash && prev.bucket !== 'viewed'
            if (justFinishedWorking || replyChanged || newlyUnread) {
              if (hasLiveActivity && !unreadFlag) {
                nextBucket = 'viewed'
                nextReason = null
                nextReviewSince = null
                nextViewedAt = now
                nextPinnedReview = false
              } else {
                nextBucket = 'review'
                nextReason = 'completed_unread'
                nextReviewSince = updatedAt || now
                nextViewedAt = null
                nextPinnedReview = false
              }
              storeDirty = true
            } else if (prev.bucket === 'review' && prev.reason !== 'needs_decision') {
              const readDirectlyInOrca =
                !nextPinnedReview &&
                hasLiveActivity &&
                !unreadFlag &&
                (prev.lastUnread === true || isCurrentlyActiveWorkspace || now - (prev.reviewSinceAt || now) > 12_000)
              if (readDirectlyInOrca) {
                nextBucket = 'viewed'
                nextReason = null
                nextReviewSince = null
                nextViewedAt = now
                storeDirty = true
              } else if (replyHash === prev.acknowledgedReplyHash) {
                nextBucket = 'cleared'
                storeDirty = true
              }
            } else if (prev.bucket === 'viewed') {
              const elapsed = prev.viewedAt ? now - prev.viewedAt : VIEWED_EXPIRE_MS + 1
              const awayAndDone = !isCurrentlyActiveWorkspace && elapsed >= VIEWED_AWAY_EXPIRE_MS
              if (elapsed >= VIEWED_EXPIRE_MS || awayAndDone) {
                nextBucket = 'cleared'
                nextAckHash = replyHash
                nextViewedAt = null
                storeDirty = true
              }
            }
          }
        }

        store.records[key] = {
          key,
          botName,
          chatId,
          bucket: nextBucket,
          reason: nextReason,
          lastRawState: rawState,
          lastReplyHash: replyHash,
          lastPromptHash: promptHash,
          acknowledgedReplyHash: nextAckHash,
          reviewSinceAt: nextReviewSince,
          viewedAt: nextViewedAt,
          lastUnread: unreadFlag,
          pinnedReview: nextPinnedReview,
          lastSeenAt: now
        }

        let chatTitle = deriveChatTitle(chat.title, promptRaw, Boolean(chat.home))
        if (hasLiveDispatch && chatDispatches[0]?.itemTitle && (/^https?:\/\//i.test(chat.title || '') || chatTitle === 'Home')) {
          chatTitle = chatDispatches[0].itemTitle
        }
        const agentType = live?.agentType || b.agent || 'agent'

        if (nextBucket === 'working') {
          const extraSubs = !attachedSubs && subsForBot.length > 0 ? subsForBot : []
          if (extraSubs.length > 0) attachedSubs = true
          const combinedSubs = [...chatDispatches, ...extraSubs]
          const dispatchStarted = hasLiveDispatch ? chatDispatches[0].startedAt : 0
          workingDesk.push({
            key,
            botName,
            chatId,
            workspaceId,
            chatTitle,
            taskSnippet: (hasLiveDispatch ? chatDispatches[0].summary : '') || promptClean || replyClean || '',
            startedAt: Number(
              dispatchStarted || live?.mainAgent?.stateStartedAt || live?.stateStartedAt || updatedAt || now
            ),
            agentType,
            isActiveChat: isCurrentlyActiveWorkspace && Boolean(chat.home),
            subWorkers: combinedSubs
          })
          botActivePresence += 1
        } else if (nextBucket === 'review') {
          reviewQueue.push({
            key,
            kind: 'chat',
            botName,
            chatId,
            workspaceId,
            chatTitle,
            reason: nextReason || 'completed_unread',
            summary: replyClean || promptClean || '',
            reviewSinceAt: nextReviewSince || updatedAt || now,
            agentType,
            isActiveChat: isCurrentlyActiveWorkspace && Boolean(chat.home)
          })
          botActivePresence += 1
        } else if (nextBucket === 'viewed') {
          viewedBench.push({
            key,
            kind: 'chat',
            botName,
            chatId,
            workspaceId,
            chatTitle,
            summary: replyClean || promptClean || '',
            viewedAt: nextViewedAt || updatedAt || now,
            agentType,
            isActiveChat: isCurrentlyActiveWorkspace && Boolean(chat.home)
          })
          botActivePresence += 1
        } else if (rawState === 'done' && updatedAt > 0 && now - updatedAt <= 48 * 60 * 60 * 1000) {
          recentCleared.push({
            key,
            botName,
            chatId,
            workspaceId,
            chatTitle,
            summary: replyClean || promptClean || '',
            updatedAt,
            agentType
          })
        }
      }

      const fallbackSubs = [...unattachedItemDispatches, ...(!attachedSubs ? subsForBot : [])]
      if (fallbackSubs.length > 0) {
        workingDesk.push({
          key: `subworker::${botName}`,
          botName,
          chatId: homeChatId,
          workspaceId,
          chatTitle: fallbackSubs[0].name,
          taskSnippet: fallbackSubs.map((s) => s.summary || s.name).join(', '),
          startedAt: Number(fallbackSubs[0].startedAt || now),
          agentType: b.agent || 'agent',
          isActiveChat: false,
          subWorkers: fallbackSubs
        })
        botActivePresence += 1
      }

      if (botActivePresence === 0) {
        idleLounge.push({
          key: `idle::${botName}`,
          botName,
          workspaceId,
          homeChatId,
          specialty: cleanText(b.specialty || '', 42),
          agentType: b.agent || 'agent',
          chatCount: allChats.length,
          lastActivityAt: botLatestActivity,
          isActiveWorkspace: Boolean(workspaceId && workspaceId === activeWorkspaceId),
          slackMood: pickMood(botName)
        })
      }
    }

    if (!store.bootstrapped) {
      store.bootstrapped = true
      storeDirty = true
    }

    for (const [k, rec] of Object.entries(store.records)) {
      if (!seenKeys.has(k) && now - (rec.lastSeenAt || 0) > PRUNE_MS) {
        delete store.records[k]
        storeDirty = true
      }
    }

    if (storeDirty) {
      await saveStore()
    }

    reviewQueue.sort((a, b) => {
      if (a.reason !== b.reason) return a.reason === 'needs_decision' ? -1 : 1
      return b.reviewSinceAt - a.reviewSinceAt
    })
    viewedBench.sort((a, b) => b.viewedAt - a.viewedAt)
    workingDesk.sort((a, b) => b.startedAt - a.startedAt)
    idleLounge.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    recentCleared.sort((a, b) => b.updatedAt - a.updatedAt)

    const snapshot = {
      updatedAt: now,
      activeWorkspaceId,
      activeBotName,
      reviewQueue,
      viewedBench,
      workingDesk,
      idleLounge,
      recentCleared: recentCleared.slice(0, 12),
      counts: {
        review: reviewQueue.length,
        decision: reviewQueue.filter((r) => r.reason === 'needs_decision').length,
        viewed: viewedBench.length,
        working: workingDesk.length,
        idleBots: idleLounge.length,
        totalBots: bots.length
      },
      error: null
    }
    lastSnapshot = snapshot
    void updateStatusBar(snapshot)
    return snapshot
  }

  async function refresh(broadcast = true) {
    if (refreshPromise) return refreshPromise
    refreshPromise = collectSnapshot()
      .catch((err) => {
        const msg = String(err?.message || err)
        orca.log(`collectSnapshot error: ${msg}`)
        return (
          lastSnapshot || {
            updatedAt: Date.now(),
            activeWorkspaceId: null,
            activeBotName: null,
            reviewQueue: [],
            viewedBench: [],
            workingDesk: [],
            idleLounge: [],
            recentCleared: [],
            counts: { review: 0, decision: 0, viewed: 0, working: 0, idleBots: 0, totalBots: 0 },
            error: msg
          }
        )
      })
      .finally(() => {
        refreshPromise = null
      })
    const snap = await refreshPromise
    if (broadcast) {
      orca.panels.post('garden.snapshot', snap)
    }
    return snap
  }

  function scheduleRefresh() {
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void refresh(true)
    }, DEBOUNCE_MS)
  }

  orca.panels.handle('garden.getSnapshot', async (input) => {
    if (!input?.force && lastSnapshot && Date.now() - lastSnapshot.updatedAt < 10_000) {
      return lastSnapshot
    }
    if (input?.force) itemsCacheAt = 0
    return await refresh(false)
  })

  orca.panels.handle('garden.open', async (input) => {
    await ensureStore()
    const botName = (input?.botName || '').trim()
    const chatId = (input?.chatId || '').trim()
    const workspaceId = (input?.workspaceId || '').trim()
    let jumped = false
    let method = 'none'
    let lastErr = ''

    if (workspaceId && workspaceId !== lastSnapshot?.activeWorkspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        jumped = true
        method = 'workspace'
      } catch (err) {
        lastErr = String(err?.message || err)
      }
    }

    if (chatId && botName) {
      try {
        await runOrcaJson(['bot', 'chats', 'open', chatId, '--bot', botName, '--focus', '--json'], 8_000)
        jumped = true
        method = 'bot-chat'
      } catch (err) {
        lastErr = String(err?.message || err)
      }
    }

    if (!jumped && workspaceId) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        jumped = true
        method = 'workspace'
      } catch (err) {
        lastErr = String(err?.message || err)
      }
    }

    let movedToViewed = false
    if (input?.key && store.records[input.key]) {
      const rec = store.records[input.key]
      if (rec.bucket === 'review' && rec.reason !== 'needs_decision') {
        rec.bucket = 'viewed'
        rec.viewedAt = Date.now()
        rec.pinnedReview = false
        movedToViewed = true
        await saveStore()
      }
    }

    const snap = movedToViewed ? await refresh(true) : lastSnapshot
    return {
      ok: jumped,
      method,
      movedToViewed,
      snapshot: movedToViewed ? snap : null,
      error: jumped ? null : lastErr || 'Could not locate target conversation'
    }
  })

  orca.panels.handle('garden.ack', async (input) => {
    await ensureStore()
    const key = input?.key
    if (key && store.records[key]) {
      store.records[key].bucket = 'cleared'
      store.records[key].acknowledgedReplyHash = store.records[key].lastReplyHash
      store.records[key].reviewSinceAt = null
      store.records[key].viewedAt = null
      store.records[key].pinnedReview = false
      await saveStore()
    }
    const snap = await refresh(true)
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('garden.ackAll', async () => {
    await ensureStore()
    for (const rec of Object.values(store.records)) {
      if (rec.bucket === 'review' && rec.reason !== 'needs_decision') {
        rec.bucket = 'cleared'
        rec.acknowledgedReplyHash = rec.lastReplyHash
        rec.reviewSinceAt = null
        rec.viewedAt = null
        rec.pinnedReview = false
      }
    }
    await saveStore()
    const snap = await refresh(true)
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('garden.clearViewed', async () => {
    await ensureStore()
    for (const rec of Object.values(store.records)) {
      if (rec.bucket === 'viewed') {
        rec.bucket = 'cleared'
        rec.acknowledgedReplyHash = rec.lastReplyHash
        rec.viewedAt = null
      }
    }
    await saveStore()
    const snap = await refresh(true)
    return { ok: true, snapshot: snap }
  })

  orca.panels.handle('garden.reopen', async (input) => {
    await ensureStore()
    const key = input?.key
    if (key && store.records[key]) {
      store.records[key].bucket = 'review'
      store.records[key].reason = 'completed_unread'
      store.records[key].acknowledgedReplyHash = null
      store.records[key].reviewSinceAt = Date.now()
      store.records[key].viewedAt = null
      store.records[key].pinnedReview = true
      await saveStore()
    }
    const snap = await refresh(true)
    return { ok: true, snapshot: snap }
  })

  orca.commands.register('bot-garden.show', async () => {
    try {
      const child = spawn(ORCA_BIN, ['plugin', 'open', PLUGIN_KEY, '--panel', 'garden'], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
        env: buildEnv()
      })
      child.unref()
    } catch {
      // ignore
    }
  })
  orca.commands.register('bot-garden.refresh', async () => {
    await refresh(true)
  })

  for (const ev of ['agent.status.changed', 'workspace.changed', 'workspace.created', 'workspace.removed']) {
    try {
      const sub = orca.events.on(ev, () => {
        if (ev === 'agent.status.changed') itemsCacheAt = 0
        scheduleRefresh()
      })
      if (sub) subs.push(sub)
    } catch {
      // ignore
    }
  }

  pollTimer = setInterval(() => {
    void refresh(true)
  }, POLL_MS)

  void refresh(true)

  stopActive = () => {
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    for (const s of subs) s.dispose?.()
  }
}

export function deactivate() {
  stopActive?.()
  stopActive = null
}
