import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CREDENTIAL_KEY = 'llm-pi-ai/openai-codex'
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const PREFERENCES_PATH = join(DSH_HOME, 'dsh-go', 'plugins', 'local-codex-usage', 'preferences.json')
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const TOKEN_URL = 'https://auth.openai.com/oauth/token'
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const REFRESH_AHEAD_MS = 2 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15000
const CACHE_OK_MS = 60 * 1000
const CACHE_ERROR_MS = 10 * 1000

let cached
let cachedUntil = 0
let inFlight
let displayMode = 'full'
const stripRefreshers = new Set()

try {
  const saved = JSON.parse(readFileSync(PREFERENCES_PATH, 'utf8'))
  if (saved?.displayMode === 'compact' || saved?.displayMode === 'full') displayMode = saved.displayMode
} catch {}

function saveDisplayMode(next) {
  const previous = displayMode
  displayMode = next
  try {
    mkdirSync(join(DSH_HOME, 'dsh-go', 'plugins', 'local-codex-usage'), { recursive: true, mode: 0o700 })
    const tempPath = `${PREFERENCES_PATH}.tmp-${process.pid}`
    writeFileSync(tempPath, JSON.stringify({ displayMode }) + '\n', { mode: 0o600 })
    renameSync(tempPath, PREFERENCES_PATH)
    chmodSync(PREFERENCES_PATH, 0o600)
    for (const refresh of stripRefreshers) refresh()
    return true
  } catch {
    displayMode = previous
    return false
  }
}

function safePayload(record) {
  const value = record?.kind === 'grant' ? record.payload : null
  if (value?.type !== 'oauth' || typeof value.access !== 'string' || !value.access) return null
  return value
}

function decodeClaims(token) {
  try {
    const payload = token.split('.')[1]
    if (!payload) return {}
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

async function currentCredential(credentials, signal) {
  if (!credentials) return null
  let latest
  await credentials.modifyRecord(CREDENTIAL_KEY, async (record) => {
    const payload = safePayload(record)
    if (!payload) return undefined
    if (typeof payload.refresh !== 'string' || !payload.refresh) {
      latest = payload
      return undefined
    }
    if (Number.isFinite(payload.expires) && payload.expires > Date.now() + REFRESH_AHEAD_MS) {
      latest = payload
      return undefined
    }

    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: payload.refresh,
        client_id: CLIENT_ID,
      }),
      signal: requestSignal,
    })
    if (!response.ok) {
      latest = payload
      return undefined
    }
    const token = await response.json()
    if (typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' || !Number.isFinite(token.expires_in)) {
      latest = payload
      return undefined
    }
    const refreshed = {
      ...payload,
      access: token.access_token,
      refresh: token.refresh_token,
      expires: Date.now() + token.expires_in * 1000,
    }
    latest = refreshed
    return { kind: 'grant', payload: refreshed }
  })
  if (latest) return latest
  return safePayload(await credentials.readRecord(CREDENTIAL_KEY))
}

function normalizeWindow(item, expectedSeconds, nowMs) {
  if (!item || item.limit_window_seconds !== expectedSeconds || !Number.isFinite(item.used_percent)) return null
  const used = Math.max(0, Math.min(100, Math.round(item.used_percent)))
  let resetsAt = null
  if (Number.isFinite(item.reset_at)) resetsAt = item.reset_at * 1000
  else if (Number.isFinite(item.reset_after_seconds)) resetsAt = nowMs + item.reset_after_seconds * 1000
  return { remaining: 100 - used, resetsAt }
}

function normalizeUsage(value) {
  const now = Date.now()
  const rate = value?.rate_limit
  const windows = [rate?.primary_window, rate?.secondary_window]
  let fiveHour = null
  let weekly = null
  for (const item of windows) {
    if (!fiveHour && item?.limit_window_seconds === 18000) fiveHour = normalizeWindow(item, 18000, now)
    if (!weekly && item?.limit_window_seconds === 604800) weekly = normalizeWindow(item, 604800, now)
  }
  return fiveHour || weekly ? { status: 'ok', fiveHour, weekly, checkedAt: now } : { status: 'no-windows', fiveHour: null, weekly: null, checkedAt: now }
}

async function queryUsage(credentials, signal) {
  try {
    const payload = await currentCredential(credentials, signal)
    if (!payload) return { status: 'not-authenticated', fiveHour: null, weekly: null, checkedAt: Date.now() }
    if (signal.aborted) return { status: 'unavailable', fiveHour: null, weekly: null, checkedAt: Date.now() }

    const claims = decodeClaims(payload.access)
    const accountId = payload.accountId || claims['https://api.openai.com/auth']?.chatgpt_account_id
    if (!accountId) return { status: 'not-authenticated', fiveHour: null, weekly: null, checkedAt: Date.now() }

    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
    const response = await fetch(USAGE_URL, {
      headers: {
        authorization: `Bearer ${payload.access}`,
        'chatgpt-account-id': accountId,
        originator: 'pi',
        'user-agent': 'codex_cli_rs/0.50.0',
        accept: 'application/json',
      },
      signal: requestSignal,
    })
    if (response.status === 401) return { status: 'not-authenticated', fiveHour: null, weekly: null, checkedAt: Date.now() }
    if (!response.ok) return { status: 'unavailable', fiveHour: null, weekly: null, checkedAt: Date.now() }
    const result = normalizeUsage(await response.json())
    const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type
    return { ...result, plan: typeof plan === 'string' ? plan : '—' }
  } catch {
    return { status: 'unavailable', fiveHour: null, weekly: null, checkedAt: Date.now() }
  }
}

function readUsage(credentials, force = false) {
  if (inFlight) return inFlight
  if (!force && cached && Date.now() < cachedUntil) return Promise.resolve(cached)
  const controller = new AbortController()
  inFlight = queryUsage(credentials, controller.signal).then((result) => {
    cached = result
    cachedUntil = Date.now() + (result.status === 'ok' ? CACHE_OK_MS : CACHE_ERROR_MS)
    return result
  }).finally(() => { inFlight = undefined })
  return inFlight
}

function resetLabel(ms) {
  if (!Number.isFinite(ms)) return '重置时间暂不可用'
  const date = new Date(ms)
  if (!Number.isFinite(date.valueOf())) return '重置时间暂不可用'
  return `重置：${date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
}

function panelData(result, mode = displayMode) {
  const ok = result.status === 'ok'
  const statusText = ok
    ? '额度已更新'
    : result.status === 'not-authenticated'
      ? '未找到有效的 ChatGPT 登录凭证；请在 dsh 中重新登录 Codex。'
      : result.status === 'no-windows'
        ? '账号接口未返回可识别的额度窗口。'
        : '暂时读取不到额度，请稍后刷新。'
  const statusTone = ok ? 'good' : result.status === 'not-authenticated' || result.status === 'no-windows' ? 'warn' : 'bad'
  return {
    statusText,
    statusTone,
    plan: result.plan || '—',
    displayMode: mode,
    displayModeLabel: mode === 'compact' ? '紧凑' : '完整',
    checkedAt: result.checkedAt ? new Date(result.checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '—',
    fiveHourRemaining: result.fiveHour?.remaining ?? null,
    fiveHourValue: result.fiveHour ? `${result.fiveHour.remaining}%` : '—',
    fiveHourCaption: result.fiveHour ? resetLabel(result.fiveHour.resetsAt) : '当前套餐未返回 5 小时窗口',
    weeklyRemaining: result.weekly?.remaining ?? null,
    weeklyValue: result.weekly ? `${result.weekly.remaining}%` : '—',
    weeklyCaption: result.weekly ? resetLabel(result.weekly.resetsAt) : '当前套餐未返回每周窗口',
  }
}

function stripText(result, mode = displayMode) {
  if (result.status === 'not-authenticated') return mode === 'compact' ? 'GPT需登录' : 'GPT额度：需登录'
  if (result.status !== 'ok') return mode === 'compact' ? '额度暂不可用' : 'GPT额度：暂不可用'
  const five = result.fiveHour ? `${result.fiveHour.remaining}%` : '—'
  const week = result.weekly ? `${result.weekly.remaining}%` : '—'
  return mode === 'compact' ? `5h${five}·周${week}` : `5h剩余${five} · 周剩余${week}`
}

function selectedCodexModel(sessions, defaults, sessionId) {
  if (!sessionId) return false
  try {
    const projection = sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('modelSelection')
    const selection = projection?.getSnapshot?.()?.next ?? defaults?.currentSelection?.()
    return selection?.provider === 'openai-codex'
  } catch {
    return false
  }
}

export const name = 'local-codex-usage'

export function apply(ctx) {
  ctx.inject(['dshGo', 'credentials', 'sessions'], (ctx) => {
    const credentials = ctx.get('credentials')
    const sessions = ctx.get('sessions')
    const defaults = ctx.get('agentDefaultModel')
    if (!credentials) return

    ctx.dshGo.strip('quota-strip', (scope, emit) => {
      let alive = true
      let timer
      let projection
      try {
        projection = scope?.sessionId
          ? sessions?.binding?.(scope.sessionId)?.session?.projections?.faceOf?.('modelSelection')
          : undefined
      } catch {}

      const activeModel = () => selectedCodexModel(sessions, defaults, scope?.sessionId)
      const update = async () => {
        if (!alive || !activeModel()) return
        const result = await readUsage(credentials)
        if (alive && activeModel()) emit({ text: stripText(result), icon: 'chart', tone: result.status === 'ok' ? 'good' : 'warn' })
      }
      const sync = () => {
        if (!alive) return
        if (!activeModel()) {
          if (timer) clearInterval(timer)
          timer = undefined
          emit(null)
          return
        }
        emit({ text: 'GPT额度读取中…', icon: 'chart' })
        if (!timer) timer = setInterval(() => { void update() }, 60 * 1000)
        void update()
      }
      const unsubscribe = projection?.subscribe?.(sync)
      stripRefreshers.add(sync)
      sync()
      return () => {
        alive = false
        stripRefreshers.delete(sync)
        if (timer) clearInterval(timer)
        if (typeof unsubscribe === 'function') unsubscribe()
      }
    })

    ctx.dshGo.panel('quota-panel', {
      view: () => ({
        v: 2,
        type: 'stack',
        title: 'GPT 额度',
        accent: 'app',
        children: [
          { type: 'callout', tone: { $: 'data.statusTone' }, text: { $: 'data.statusText' } },
          { type: 'text', text: { $: 'data.plan' }, tone: 'muted', style: { size: 'caption' } },
          { type: 'text', text: '状态条长度', tone: 'muted', style: { size: 'caption' } },
          { type: 'options', id: 'display-mode', options: [{ label: '紧凑', value: 'compact' }, { label: '完整', value: 'full' }], selected: { $: 'data.displayMode' } },
          { type: 'progress', value: { $: 'data.fiveHourRemaining' }, max: 100, label: '5 小时剩余', caption: { $: 'data.fiveHourCaption' }, tone: 'blue' },
          { type: 'progress', value: { $: 'data.weeklyRemaining' }, max: 100, label: '每周剩余', caption: { $: 'data.weeklyCaption' }, tone: 'teal' },
          { type: 'text', text: { $: 'data.checkedAt' }, tone: 'muted', style: { size: 'caption' } },
          { type: 'actions', items: [{ label: '立即刷新', action: 'refresh', icon: 'refresh' }] },
        ],
      }),
      data: (scope, emit) => {
        let alive = true
        emit(panelData({ status: 'unavailable', fiveHour: null, weekly: null, checkedAt: Date.now() }))
        const update = async (force = false) => {
          const result = await readUsage(credentials, force)
          if (alive) emit(panelData(result))
        }
        void update()
        const timer = setInterval(() => { void update() }, 60 * 1000)
        return () => { alive = false; clearInterval(timer) }
      },
      actions: {
        'display-mode': (scope, event) => {
          const next = event?.value?.value ?? event?.value
          if (next !== 'compact' && next !== 'full') return { toast: '显示档位无效' }
          if (!saveDisplayMode(next)) return { toast: '档位保存失败' }
          const current = cached || { status: 'unavailable', fiveHour: null, weekly: null, checkedAt: Date.now() }
          return { patch: panelData(current, displayMode), toast: next === 'compact' ? '已切换为紧凑显示' : '已切换为完整显示' }
        },
        refresh: () => ({
          pending: { label: '正在刷新', timeoutMs: 20000 },
          result: async () => {
            const result = await readUsage(credentials, true)
            return { patch: panelData(result), toast: result.status === 'ok' ? '额度已刷新' : '暂时读取不到额度' }
          },
        }),
      },
    })
  })
}
