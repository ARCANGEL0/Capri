import {
  AudioInputSource,
  waitForEvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk'
import { pxTruncate } from '@evenrealities/pretext'
import { detectInteractivePrompt, presentAgentScreen, type InteractivePrompt } from './agent-presentation'
import { AgentOutput } from './agent-output'
import { TerminalScreen } from './terminal-screen'
import { connectCapriRuntime, type CapriRuntime } from './even'
import {
  isSttReady,
  normalizePcm16,
  parseSttSettings,
  pcmBytesToWav,
  pcmStats,
  resamplePcm16,
  transcribe,
  type SttSettings,
} from './stt'
import { maxScrollOffset, pageFromEnd, turnTranscript, wrapLine, MAX_BODY_LINES } from './chat-view'
import { maxReviewOffset, reviewBody } from './review-text'
import { historyLines, historyHasTurn, historyReplyAfterUser, mergeTranscript, type HistoryTurn } from './transcript-history'
import { resolveTapIndex } from './input-router'
import { eventTypeOf, isEventType, menuIDFromEvent } from './event-intent'
import { runtimeChoices } from './runtime-choice'
import { ACK_PULSE_MS, interactionActive, moveSelection, swipePageDelta } from './gesture'
import { sortSessionsByLastUsed } from './session-order'
import { Hud, type HudView } from './glasses/hud/display'
import { extractActivity } from './session-activity'
import { formatElapsed } from './hud-text'
import { SPLASH_LAYOUT } from './glasses/hud/layouts'
import {
  PhoneUI,
  readSettings,
  writeSettings,
  type PhoneSnapshot,
  type PhoneRuntimeDevice,
  type CapriSettings,
} from './phone-ui'
import './style.css'

type Screen = 'devices' | 'session-choice' | 'new_agent' | 'new_session' | 'resume' | 'runtimes' | 'chat' | 'review' | 'approval' | 'terminal' | 'more' | 'error' | 'briefing' | 'stt-error'
type Device = { name: string; ip: string; sshHost?: string; os?: string; sshEligible?: boolean; online: boolean; baseUrl: string; token?: string; available: boolean; checking?: boolean; capriHost?: boolean; configuredName?: string; sshAvailable?: boolean; controllerName?: string }
type Agent = { id: string; name: string; available: boolean; runtimes?: string[] }
type SessionInfo = { id: string; agent: string; title: string; updatedAt?: number; runtime?: string; cwd?: string; needsApproval?: boolean }
type Approval = { agent: string; prompt: string; options: Array<{ id: string; label: string }> }
type Row = { label: string; action: string; value?: string; detail?: string; activity?: string; approval?: boolean }
type ChatLine = { kind: 'out' | 'in' | 'sys'; text: string; timestamp?: number; replyCount?: number }
type ApiBody = BodyInit | Record<string, unknown>
type ApiInit = Omit<RequestInit, 'body'> & { body?: ApiBody; timeoutMs?: number }

const API_TOKEN = import.meta.env.VITE_CAPRI_RUNTIME_TOKEN ?? ''
const RUNTIME_DEVICES_KEY = 'capri.runtime.devices.v1'
const PHONE_STORAGE_KEYS = [
  RUNTIME_DEVICES_KEY,
  'capri.phone.settings.v1',
  'capri.phone.commands.v1',
  'capri.stt.settings.v1',
  'capri.runtime-sessions.v1',
  'capri.chat-transcripts.v1',
  'capri.approval-sessions.v1',
]
const LIST_PAGE_SIZE = 5
const MAX_HISTORY = 500
const MAX_HISTORY_TURNS = 120
// Claude's previous default (kimi-k3.1-pro / high effort) took minutes to
// answer a one-word prompt. Capri's default should feel like chat, so new
// Claude sessions start on the sub-second NIM model and users can still pick
// a slower model from the MODELS menu.
const FAST_AGENT_MODELS: Record<string, string> = {
  claude: 'nvidia/nemotron-3.5-lightning-30b-a3b',
  nclaude: 'nvidia/nemotron-3.5-lightning-30b-a3b',
}

const SPLASH_FRAME_MS = 90
const SPLASH_FRAMES = 5

let phoneUI: PhoneUI | undefined
let bridge: Awaited<ReturnType<typeof waitForEvenAppBridge>> | undefined
let runtime: CapriRuntime | undefined
let hud: Hud | undefined
let unsubscribeHub: (() => void) | undefined
let lensReady = false
let runtimeDevicesCache: PhoneRuntimeDevice[] | undefined
let runtimeDevicesRevision = 0
let settings: CapriSettings = readSettings()
const STT_SETTINGS_KEY = 'capri.stt.settings.v1'
let sttSettings: SttSettings = readSttSettings()
let screen: Screen = 'devices'
let rows: Row[] = []
let selectedRow = 0
let listPage = 0
let navigationToken = 0
let devices: Device[] = []
let activeDevice: Device | undefined
let agents: Agent[] = []
let activeAgent: Agent | undefined
let activeRuntime = ''
let modelChoices: string[] = []
let activeModel = ''
let sessions: SessionInfo[] = []
let activeSession: SessionInfo | undefined
let pendingResumeSession: SessionInfo | undefined
let activeSavedSessionId = ''
const APPROVAL_SESSIONS_KEY = 'capri.approval-sessions.v1'
const RUNTIME_SESSIONS_KEY = 'capri.runtime-sessions.v1'
const CHAT_TRANSCRIPTS_KEY = 'capri.chat-transcripts.v1'

function runtimeSessionKey(device: string, savedId: string): string { return `${device}:${savedId}` }

function readSttSettings(): SttSettings {
  try { return parseSttSettings(localStorage.getItem(STT_SETTINGS_KEY)) } catch { return parseSttSettings(null) }
}

async function hydratePersistentSettings(): Promise<void> {
  if (!bridge) return
  try {
    const stored = await bridge.getLocalStorage(STT_SETTINGS_KEY)
    const parsed = parseSttSettings(stored)
    if (parsed.provider || parsed.apiKey || parsed.model || parsed.language) {
      sttSettings = parsed
      sttStatus = isSttReady(sttSettings) ? `${sttSettings.provider} is ready` : sttStatus
      updatePhoneUI(true)
    }
  } catch {
    // Web fallback remains available when native storage is unavailable.
  }
}

function parseRuntimeDevices(raw: string | null): PhoneRuntimeDevice[] | undefined {
  if (!raw) return []
  try {
    const value = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.filter((item): item is PhoneRuntimeDevice => Boolean(item) && typeof item.name === 'string' && typeof item.baseUrl === 'string' && typeof item.token === 'string' && item.name.trim() && /^https:\/\//i.test(item.baseUrl) && item.token.trim())
  } catch {
    return undefined
  }
}

function readBrowserRuntimeDevices(): PhoneRuntimeDevice[] {
  try { return parseRuntimeDevices(localStorage.getItem(RUNTIME_DEVICES_KEY)) ?? [] } catch { return [] }
}

function readRuntimeDevices(): PhoneRuntimeDevice[] {
  return runtimeDevicesCache ?? readBrowserRuntimeDevices()
}

function writeRuntimeDevices(devicesToWrite: PhoneRuntimeDevice[]): void {
  runtimeDevicesRevision += 1
  runtimeDevicesCache = devicesToWrite
  try {
    localStorage.setItem(RUNTIME_DEVICES_KEY, JSON.stringify(devicesToWrite))
    void navigator.storage?.persist?.()
  } catch { /* setup remains available for this launch */ }
  if (bridge) void bridge.setLocalStorage(RUNTIME_DEVICES_KEY, JSON.stringify(devicesToWrite)).catch(() => undefined)
}

async function hydrateRuntimeDevices(): Promise<void> {
  const browserDevices = readBrowserRuntimeDevices()
  const revision = runtimeDevicesRevision
  if (!bridge) {
    runtimeDevicesCache = browserDevices
    return
  }
  try {
    const raw = await bridge.getLocalStorage(RUNTIME_DEVICES_KEY)
    if (revision !== runtimeDevicesRevision) return
    const persisted = parseRuntimeDevices(raw)
    if (persisted === undefined) {
      runtimeDevicesCache = browserDevices
      return
    }
    if (persisted.length) {
      runtimeDevicesCache = persisted
      try { localStorage.setItem(RUNTIME_DEVICES_KEY, JSON.stringify(persisted)) } catch {}
      return
    }
    runtimeDevicesCache = browserDevices
    void bridge.setLocalStorage(RUNTIME_DEVICES_KEY, JSON.stringify(browserDevices)).catch(() => undefined)
  } catch {
    if (revision === runtimeDevicesRevision) runtimeDevicesCache = browserDevices
  }
}

function runtimeHostDevices(): Device[] {
  return readRuntimeDevices().map((item) => ({
    name: item.name,
    ip: item.baseUrl.replace(/^https:\/\//i, '').replace(/:\d+\/?$/, ''),
    baseUrl: item.baseUrl.replace(/\/$/, ''),
    token: item.token,
    online: false,
    available: false,
    checking: true,
    capriHost: true,
  }))
}

function primeConfiguredDevices(): void {
  const hosts = runtimeHostDevices()
  devices = hosts
  rows = hosts.map((host) => ({ label: `${host.name}  /  ${host.ip}   ...`, action: 'device', value: host.name }))
  status = hosts.length ? 'CHECKING DECKS' : 'SETUP REQUIRED  ·  PAIR A RUNTIME'
  updatePhoneUI(true)
}

function readRuntimeSession(device: string, savedId: string): string {
  try {
    const value = JSON.parse(localStorage.getItem(RUNTIME_SESSIONS_KEY) ?? '{}') as Record<string, unknown>
    return typeof value[runtimeSessionKey(device, savedId)] === 'string' ? value[runtimeSessionKey(device, savedId)] as string : ''
  } catch {
    return ''
  }
}

function writeRuntimeSession(device: string, savedId: string, runtimeId?: string): void {
  if (!savedId) return
  try {
    const value = JSON.parse(localStorage.getItem(RUNTIME_SESSIONS_KEY) ?? '{}') as Record<string, unknown>
    const key = runtimeSessionKey(device, savedId)
    if (runtimeId) value[key] = runtimeId
    else delete value[key]
    localStorage.setItem(RUNTIME_SESSIONS_KEY, JSON.stringify(value))
  } catch { /* optional runtime recovery */ }
}

function rememberEphemeralRuntime(device: string, runtimeId: string): void {
  try {
    const value = JSON.parse(localStorage.getItem(RUNTIME_SESSIONS_KEY) ?? '{}') as Record<string, unknown>
    value[`${device}:active:${runtimeId}`] = runtimeId
    localStorage.setItem(RUNTIME_SESSIONS_KEY, JSON.stringify(value))
  } catch { /* optional runtime recovery */ }
}

async function closeKnownRuntimeSessions(device: Device): Promise<void> {
  let stored: Record<string, unknown> = {}
  try {
    stored = JSON.parse(localStorage.getItem(RUNTIME_SESSIONS_KEY) ?? '{}') as Record<string, unknown>
  } catch {
    return
  }
  const runtimeIds = Object.entries(stored)
    .filter(([key, value]) => key.startsWith(`${device.name}:`) && typeof value === 'string')
    .map(([, value]) => value as string)
  if (!runtimeIds.length) return
  await Promise.all(runtimeIds.map(async (runtimeId) => {
    try {
      await requestJson(device, `/api/v1/sessions/${encodeURIComponent(runtimeId)}`, { method: 'DELETE', timeoutMs: 4000 })
    } catch {
      // A stale runtime is already gone; keep trying the remaining sessions.
    }
  }))
  for (const key of Object.keys(stored)) if (key.startsWith(`${device.name}:`)) delete stored[key]
  try { localStorage.setItem(RUNTIME_SESSIONS_KEY, JSON.stringify(stored)) } catch { /* optional recovery */ }
}

function readChatTranscript(device: string, savedId: string): string {
  if (!savedId) return ''
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_TRANSCRIPTS_KEY) ?? '{}') as Record<string, unknown>
    return typeof value[runtimeSessionKey(device, savedId)] === 'string' ? value[runtimeSessionKey(device, savedId)] as string : ''
  } catch {
    return ''
  }
}

function writeChatTranscript(device: string, savedId: string, transcript: string): void {
  if (!savedId) return
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_TRANSCRIPTS_KEY) ?? '{}') as Record<string, unknown>
    value[runtimeSessionKey(device, savedId)] = transcript.slice(-2_000_000)
    localStorage.setItem(CHAT_TRANSCRIPTS_KEY, JSON.stringify(value))
  } catch { /* transcript recovery is optional */ }
}

function setAgentTranscript(value: string): void {
  agentTranscript = value
  agentOutput = new AgentOutput()
  agentOutput.feed(value)
}

// Saved sessions live in the harness (SQLite/JSONL), not in this app's local
// storage. Pull the newest turns so resuming shows the real conversation even
// when another Claude TUI has the same saved session open.
async function fetchSessionHistory(device: Device, agent: string, sessionID: string): Promise<string[] | undefined> {
  if (!sessionID || agent === 'terminal') return undefined
  try {
    const data = await requestJson(device, `/api/v1/sessions/${encodeURIComponent(sessionID)}/history?agent=${encodeURIComponent(agent)}`, {
      timeoutMs: 12000,
    }) as { history?: HistoryTurn[] }
    const lines = historyLines(Array.isArray(data.history) ? data.history : [])
    return lines.length ? lines.slice(-MAX_HISTORY_TURNS) : undefined
  } catch {
    return undefined
  }
}

function historySignature(lines: string[]): string {
  return `${lines.length}:${lines.slice(-4).join('\n')}`
}

function applySessionHistory(lines: string[], initial: boolean): void {
  const changed = historySignature(lines) !== historySignature(loadedHistoryLines)
  loadedHistoryLines = lines
  if (changed && settings.autoScroll && chatAutoFollowing) chatOffset = 0
  if (!initial) return
  // The resumed PTY starts fresh; a stale local transcript would duplicate it.
  agentScreenHistory = []
  lastAgentScreen = ''
  agentTranscript = ''
  agentOutput = new AgentOutput()
  agentTerminal.reset()
  pendingConfirmationText = ''
  pendingSentAt = 0
  chatOffset = 0
  chatAutoFollowing = true
}

async function loadSessionHistory(device: Device, agent: string, sessionID: string): Promise<boolean> {
  const lines = await fetchSessionHistory(device, agent, sessionID)
  if (!lines) return false
  applySessionHistory(lines, true)
  return true
}

function savedApprovalIds(): string[] {
  try {
    const value = JSON.parse(localStorage.getItem(APPROVAL_SESSIONS_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function setSavedApproval(id: string, pending: boolean): void {
  if (!id) return
  const ids = new Set(savedApprovalIds())
  if (pending) ids.add(id)
  else ids.delete(id)
  try { localStorage.setItem(APPROVAL_SESSIONS_KEY, JSON.stringify([...ids])) } catch { /* optional marker */ }
}

function sessionNeedsApproval(id: string, serverFlag?: boolean): boolean {
  return Boolean(serverFlag || savedApprovalIds().includes(id))
}
let activeSessionDevice: Device | undefined
let activeTargetDevice: Device | undefined
let phoneSessionsByDevice: Record<string, SessionInfo[]> = {}
let phoneAgentsByDevice: Record<string, Agent[]> = {}
let phoneModelsByDevice: Record<string, Record<string, string[]>> = {}
let status = 'Capri online'
let latestToolAction = ''
let chatHistory: ChatLine[] = []
let promptText = ''
let terminalInput = false
let audioActive = false
let audioBusy = false
let audioStartedAt = 0
let sendInFlight = false
let transcribing = false
let transcribeFrame = 0
let audioBuffers: Uint8Array[] = []
let renderInFlight = false
let renderDirty = false
let renderTimer: number | undefined
let streamAbort: AbortController | undefined
let terminalText = ''
let agentTerminal = new TerminalScreen()
let agentTranscript = ''
let agentOutput = new AgentOutput()
let agentScreenHistory: string[] = []
let loadedHistoryLines: string[] = []
let lastAgentScreen = ''
let lastShownAgentLine = ''
let screenHistoryTimer: number | undefined
let historyRefreshTimer: number | undefined
let historyRefreshInFlight = false
let pendingConfirmationText = ''
let pendingSentAt = 0
let pendingState: 'ACCEPTED' | 'QUEUED' | 'WAIT' | 'UNCONFIRMED' = 'ACCEPTED'
let confirmationTimer: number | undefined
let confirmationAttempts = 0
let modelMode: 'new' | 'change' | 'view' = 'view'
let modelReturnScreen: Screen = 'devices'
let moreReturnScreen: Screen = 'devices'
let approvalReturnScreen: Screen = 'chat'
let pendingApproval: Approval | undefined
let pendingInput: InteractivePrompt | undefined
let lastInputPrompt = ''
let errorMessage = ''
let errorReturnScreen: Screen = 'devices'
let chatOffset = 0
let chatAutoFollowing = true
let terminalOffset = 0
let reviewOffset = 0
let sessionLoading = false
let loadingFrame = 0
let statusFrame = 0
let statusTimer: number | undefined
let transcribeTimer: number | undefined
let lastInteractionAt = 0
let ackUntil = 0
let renderGeneration = 0
let loadingTimer: number | undefined
let sttStatus = ''
let briefingAngle = 0
let briefingPage: 'activity' | 'files' | 'commits' = 'activity'
let sttTesting = false
let sttError = ''
let sttErrorReturnScreen: Screen = 'chat'

// Typewriter pacing: reveal streamed agent output line-by-line on the lens
// so text feels like it's typing out rather than dumping in chunks.
let typewriterQueue: string[] = []
let typewriterTimer: number | undefined
const TYPEWRITER_MS = 60
let revealedLineCount = 0

mountPhoneUI()
runtimeDevicesCache = readBrowserRuntimeDevices()
primeConfiguredDevices()
void boot().catch((error: unknown) => console.error('Capri startup failed', error))

function mountPhoneUI(): void {
  const root = document.getElementById('app')
  if (!root) return
  phoneUI = new PhoneUI(root, {
    refresh: () => void refreshDevices(),
    loadModels: (deviceName, agent) => void loadPhoneModels(deviceName, agent),
    startSession: (deviceName, agent, model) => void phoneStartSession(deviceName, agent, model),
    resumeSession: (deviceName, session, runtime) => void phoneResumeSession(deviceName, session, runtime),
    startTerminal: (deviceName) => void phoneStartTerminal(deviceName),
    sendInput: (deviceName, text, terminal) => void phoneSendInput(deviceName, text, terminal),
    cancelReview: () => cancelReview(),
    sendTerminalKey: (deviceName, key) => void phoneSendTerminalKey(deviceName, key),
    disconnect: () => void phoneDisconnect(),
    changeModel: (deviceName, model) => void phoneChangeModel(deviceName, model),
    approval: (choice) => void phoneApprove(choice),
    interactiveChoice: (choice) => void phoneInputChoice(choice),
    talk: toggleRecording,
    saveSettings: (next) => savePhoneSettings(next),
    saveStt: (next) => savePhoneStt(next),
    testStt: (next) => void testPhoneStt(next),
    saveRuntimeDevice: (device) => saveRuntimeDevice(device),
    removeRuntimeDevice: (name) => removeRuntimeDevice(name),
    resetStorage: () => resetLocalStorage(),
  })
  updatePhoneUI(true)
}

function setSessionLoading(next: boolean): void {
  sessionLoading = next
  if (loadingTimer !== undefined) {
    window.clearInterval(loadingTimer)
    loadingTimer = undefined
  }
  if (!next) return
  loadingFrame = 0
  loadingTimer = window.setInterval(() => {
    loadingFrame = (loadingFrame + 1) % 4
    void redraw()
  }, 260)
}

function cancelPendingRender(): void {
  if (renderTimer !== undefined) {
    window.clearTimeout(renderTimer)
    renderTimer = undefined
  }
}

function noteInteraction(): void {
  const now = Date.now()
  lastInteractionAt = now
  ackUntil = now + ACK_PULSE_MS
  renderGeneration += 1
  // A queued status tick must never overwrite the state the gesture just set.
  cancelPendingRender()
}

function withAck(view: HudView): HudView {
  return Date.now() < ackUntil ? { ...view, ack: true } : view
}

function withBridgeTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`${what} timed out`)), timeoutMs)
    promise.then(
      (value) => { window.clearTimeout(timer); resolve(value) },
      (error) => { window.clearTimeout(timer); reject(error) },
    )
  })
}

function startStatusScroll(): void {
  if (statusTimer !== undefined) return
  statusTimer = window.setInterval(() => {
    // Clock ticks every 30s so HH:MM stays current on any visible screen.
    if (Date.now() % 30000 < 1000 && screen !== 'devices') void redraw()
    if (screen !== 'chat' && screen !== 'terminal' && screen !== 'briefing') return
    if (renderInFlight || interactionActive(Date.now(), lastInteractionAt)) return
    // Keep a visible "thinking" clock while the harness has accepted the
    // message but has not yet written a reply to the saved transcript.
    if (pendingSentAt && /^(?:ACCEPTED|QUEUED|WAIT|UNCONFIRMED)\b/.test(status)) {
      const seconds = Math.max(0, Math.floor((Date.now() - pendingSentAt) / 1000))
      status = `${pendingState} ${seconds}s  ·  ${(activeSession?.title ?? '').slice(0, 16)}`
    }
    statusFrame = (statusFrame + 1) % 65536
    renderLive(true)
  }, 1000)
}

function startTranscribeAnimation(): void {
  if (transcribeTimer !== undefined) return
  transcribeTimer = window.setInterval(() => {
    if (!transcribing) {
      if (transcribeTimer !== undefined) {
        window.clearInterval(transcribeTimer)
        transcribeTimer = undefined
      }
      return
    }
    transcribeFrame = (transcribeFrame + 1) % 4
    const frames = ['TRANSCRIBING VOICE ·', 'TRANSCRIBING VOICE ··', 'TRANSCRIBING VOICE ···', 'TRANSCRIBING VOICE ··']
    status = frames[transcribeFrame]
    renderLive(true)
  }, 200)
}

function markSessionAttached(): void {
  setSessionLoading(false)
  if (status === 'RESUMING SESSION...' || status === 'Opening saved session...') status = 'LIVE  ·  TAP TO TALK'
}

function showError(message: string, returnScreen: Screen = screen): void {
  errorMessage = message.replace(/\s+/g, ' ').trim().slice(0, 720) || 'Unknown Capri error'
  errorReturnScreen = returnScreen === 'error' ? 'devices' : returnScreen
  status = `ERROR  ·  ${errorMessage.slice(0, 42)}`
  screen = 'error'
  void redraw()
}

function updatePhoneUI(immediate = false): void {
  if (!phoneUI) return
  const snapshot: PhoneSnapshot = {
    devices: devices.map((device) => ({
      ...device,
      sshAvailable: Boolean(!device.available && device.online && settings.sshTargets[device.name] && device.controllerName),
    })),
    selectedDeviceName: settings.defaultDevice,
    activeSession,
    activeSessionDeviceName: activeTargetDevice?.name ?? activeSessionDevice?.name,
    activeModel,
    sessionsByDevice: phoneSessionsByDevice,
    agentsByDevice: phoneAgentsByDevice,
    modelsByDevice: phoneModelsByDevice,
    chatHistory,
    terminalText,
    agentScreenText: activeSession && activeSession.agent !== 'terminal' ? formatChat() : '',
    transcriptText: activeSession && activeSession.agent !== 'terminal' ? phoneTranscriptText() : '',
    agentScreenHeader: activeSession && activeSession.agent !== 'terminal' ? 'LIVE' : '',
    draftText: promptText,
    pendingApproval,
    pendingInput,
    status,
    recording: audioActive,
    audioBusy,
    settings,
    stt: sttSettings,
    sttStatus,
    sttTesting,
    configuredDevices: readRuntimeDevices(),
  }
  phoneUI.update(snapshot, immediate)
}

function savePhoneSettings(next: CapriSettings): void {
  settings = { ...next, defaultModels: { ...next.defaultModels } }
  if (settings.autoScroll) chatAutoFollowing = true
  writeSettings(settings)
  updatePhoneUI(true)
  if (runtime) void redraw()
  if (screen === 'chat' || screen === 'terminal') void renderLive()
}

function savePhoneStt(next: SttSettings): void {
  sttSettings = { ...next, apiKey: next.apiKey.trim(), model: next.model.trim(), language: next.language.trim() }
  try { localStorage.setItem(STT_SETTINGS_KEY, JSON.stringify(sttSettings)) } catch { /* keep the setting in memory */ }
  void bridge?.setLocalStorage(STT_SETTINGS_KEY, JSON.stringify(sttSettings)).catch(() => {})
  sttStatus = isSttReady(sttSettings) ? `${sttSettings.provider} is ready` : 'Choose a provider and API key to enable voice input'
  updatePhoneUI(true)
}

async function testPhoneStt(next: SttSettings): Promise<void> {
  savePhoneStt(next)
  if (!isSttReady(sttSettings)) return
  sttTesting = true
  sttStatus = `Testing ${sttSettings.provider}…`
  updatePhoneUI(true)
  try {
    const response = await fetch('/stt-test.wav')
    if (!response.ok) throw new Error('Embedded test audio is unavailable')
    const text = await transcribe(await response.blob(), sttSettings)
    sttStatus = text ? `Test passed · “${text}”` : 'Provider responded, but no words were detected'
  } catch (error) {
    sttStatus = error instanceof Error ? error.message : 'STT test failed'
  } finally {
    sttTesting = false
    updatePhoneUI(true)
  }
}

function saveRuntimeDevice(device: PhoneRuntimeDevice): void {
  const clean = {
    name: device.name.trim().slice(0, 64),
    baseUrl: device.baseUrl.trim().replace(/\/$/, ''),
    token: device.token.trim(),
  }
  if (!clean.name || !/^https:\/\//i.test(clean.baseUrl) || !clean.token) return
  const next = readRuntimeDevices().filter((item) => item.name.toLowerCase() !== clean.name.toLowerCase())
  next.push(clean)
  writeRuntimeDevices(next)
  settings = { ...settings, defaultDevice: clean.name }
  writeSettings(settings)
  void refreshDevices()
}

function removeRuntimeDevice(name: string): void {
  const next = readRuntimeDevices().filter((item) => item.name !== name)
  writeRuntimeDevices(next)
  if (settings.defaultDevice === name) {
    settings = { ...settings, defaultDevice: next[0]?.name ?? '' }
    writeSettings(settings)
  }
  void refreshDevices()
}

function resetLocalStorage(): void {
  runtimeDevicesRevision += 1
  try { localStorage.clear() } catch {}
  runtimeDevicesCache = []
  if (bridge) void Promise.all(PHONE_STORAGE_KEYS.map((key) => bridge?.setLocalStorage(key, '')))
  settings = readSettings()
  sttSettings = readSttSettings()
  activeDevice = undefined
  activeTargetDevice = undefined
  activeSession = undefined
  pendingResumeSession = undefined
  activeSessionDevice = undefined
  activeSavedSessionId = ''
  sessions = []
  pendingApproval = undefined
  status = 'Local storage wiped'
  updatePhoneUI(true)
  void refreshDevices()
}

async function boot(): Promise<void> {
  bridge = await waitForEvenAppBridge()
  await hydratePersistentSettings()
  runtimeDevicesCache = readBrowserRuntimeDevices()
  primeConfiguredDevices()
  void hydrateRuntimeDevices().then(() => {
    primeConfiguredDevices()
  })
  runtime = connectCapriRuntime(bridge, { layout: SPLASH_LAYOUT, menu: MENU })
  if (!runtime) {
    status = 'Lens unavailable'
    updatePhoneUI(true)
    return
  }
  hud = new Hud(runtime)
  bridge.onEvenHubEvent(handleEvent)
  startStatusScroll()
  lensReady = true
  window.addEventListener('pagehide', cleanup)

  runtime.onSwipe((dir: 'up' | 'down') => {
    if (screen === 'error') return
    noteInteraction()
    if (screen === 'briefing') {
      // Rotate the constellation with swipes.
      briefingAngle += dir === 'up' ? 0.3 : -0.3
      void redraw(false)
      return
    }
    if (screen === 'chat' || screen === 'terminal') {
      const isAgentChat = screen === 'chat' && activeSession?.agent !== 'terminal'
      const step = swipePageDelta(isAgentChat || screen === 'chat' ? visibleChatLines() : visibleTerminalLines())
      if (dir === 'down') {
        if (isAgentChat) {
          chatOffset = Math.max(0, chatOffset - step)
          if (chatOffset === 0) chatAutoFollowing = true
        } else if (screen === 'chat') {
          chatOffset = Math.max(0, chatOffset - step)
        } else {
          terminalOffset = Math.max(0, terminalOffset - step)
        }
      } else if (isAgentChat) {
        chatOffset = Math.min(maxScrollOffset(agentChatLineCount(), visibleChatLines()), chatOffset + step)
        chatAutoFollowing = false
      } else if (screen === 'chat') {
        chatOffset = Math.min(maxScrollOffset(chatHistory.length, visibleChatLines()), chatOffset + step)
      } else {
        terminalOffset = Math.min(maxScrollOffset(terminalText.split('\n').length, visibleTerminalLines()), terminalOffset + step)
      }
      void redraw(false)
      return
    }
    if (screen === 'review') {
      const options = visibleRows()
      // Swipes move selection between Send/Cancel; at the selection boundary
      // the transcript scrolls instead.
      const next = moveSelection(selectedRow, dir, options.length)
      if (next !== selectedRow) {
        selectedRow = next
        reviewOffset = 0
        void redraw(false)
        return
      }
      const step = swipePageDelta(1)
      reviewOffset = Math.max(0, Math.min(
        reviewOffset + (dir === 'up' ? step : -step),
        maxReviewOffset(promptText, options.length),
      ))
      void redraw(false)
      return
    }
    const rowsPage = visibleRows()
    const next = moveSelection(selectedRow, dir, rowsPage.length)
    if (next !== selectedRow) {
      selectedRow = next
      void redraw(false)
    }
  })

  runtime.onTap(() => noteInteraction())

  void bootSplash()
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('demoApproval')) {
    window.setTimeout(() => showApproval({
      agent: 'claude',
      prompt: 'Claude wants to run: npm test',
      options: [
        { id: 'allow_once', label: 'Allow once' },
        { id: 'deny', label: 'Deny' },
      ],
    }), 1800)
  }
}

async function bootSplash(): Promise<void> {
  if (!hud) return
  for (let frame = 1; frame <= SPLASH_FRAMES; frame++) {
    await hud.show({ kind: 'splash', progress: frame / SPLASH_FRAMES, text: 'CAPRI // BOOTING' })
    await new Promise(resolve => setTimeout(resolve, SPLASH_FRAME_MS))
  }
  await hud.show({ kind: 'splash', progress: 1, text: 'CAPRI ONLINE' })
  await refreshDevices()
}

const MENU: Array<{ id: number; label: string }> = [
  { id: 1, label: 'Devices' },
  { id: 2, label: 'Models' },
  { id: 3, label: 'Session' },
  { id: 4, label: 'More' },
  { id: 5, label: 'Briefing' },
]

function handleEvent(event: EvenHubEvent): void {
  if (!runtime) return
  handleAudio(event)
  const menuID = menuIDFromEvent(event)
  if (menuID !== undefined) {
    noteInteraction()
    void handleMenu(menuID)
    return
  }

  const sysType = eventTypeOf(event.sysEvent)
  if (isEventType(event, 7)) { cleanup(); return }
  if (sysType === 9 || sysType === 10) return // long press begins/releases
  if (isEventType(event, 3)) { noteInteraction(); goBack(); return }
  // Approval/input and review are text-only screens with no native list. Some
  // hosts still attach an empty listEvent, whose stale index would activate the
  // wrong row; always use the app's own highlighted row for their taps.
  if (screen === 'approval' || screen === 'review') {
    if (isEventType(event, 0)) {
      noteInteraction()
      const row = visibleRows()[selectedRow]
      if (row) void activateRow(row)
      return
    }
  }
  // Protobuf omits CLICK_EVENT (0), and some hosts deliver it on textEvent.
  // Reading only sysEvent made TAP TO TALK look dead on those builds.
  if (isEventType(event, 0) && !event.listEvent) {
    noteInteraction()
    if (screen === 'error') { goBack(); return }
    if (screen === 'stt-error') {
      // Retry: restart recording directly
      screen = sttErrorReturnScreen
      sttError = ''
      void startRecording()
      return
    }
    if (screen === 'briefing') {
      // Cycle: activity → files → commits → activity
      briefingPage = briefingPage === 'activity' ? 'files' : briefingPage === 'files' ? 'commits' : 'activity'
      void redraw()
      return
    }
    if (screen === 'chat' || screen === 'terminal') {
      toggleRecording()
    } else {
      const row = visibleRows()[selectedRow]
      if (row) {
        // Paint the acknowledgement marker immediately so a ring tap shows
        // › on the lens without waiting for the async action below.
        void redraw(false)
        void activateRow(row)
      }
    }
    return
  }

  const listEvent = event.listEvent
  if (!listEvent) return
  const pageRows = visibleRows()
  const index = resolveTapIndex(pageRows, listEvent.currentSelectItemName, listEvent.currentSelectItemIndex, selectedRow)
  if (index >= 0 && index !== selectedRow) {
    noteInteraction()
    selectedRow = index
    if (screen === 'review' || screen === 'approval') void redraw()
  }
  if ((listEvent.eventType ?? 0) === 0) {
    noteInteraction()
    const row = pageRows[index]
    if (row) {
      void activateRow(row)
    }
  }
}

async function handleMenu(id: number): Promise<void> {
  if (id === 1) {
    await refreshDevices()
  } else if (id === 2) {
    if (activeAgent) await openModels(activeAgent, activeSession ? 'change' : 'view')
    else await chooseAgentForModels()
  } else if (id === 3) {
    if (activeDevice) await openSessionChoice()
    else await refreshDevices()
  } else if (id === 5) {
    moreReturnScreen = screen
    screen = 'briefing'
    await redraw()
  } else if (id === 4) {
    moreReturnScreen = screen
    screen = 'more'
    listPage = 0
    rows = [
      { label: 'History older', action: 'history-older' },
      { label: 'Latest output', action: 'latest-output' },
      { label: pendingApproval ? 'Review approval' : 'Approvals', action: 'approvals' },
    ]
    if (activeSession) {
      rows.push({ label: `Session  ${activeSession.title}`, action: 'noop' })
      rows.push({ label: `Harness  ${agentLabel(activeSession.agent)}`, action: 'noop' })
      rows.push({ label: `Folder  ${sessions.find((item) => item.id === activeSession?.id)?.cwd ?? 'remote workspace'}`, action: 'noop' })
      rows.push({ label: `Model  ${activeModel || 'agent default'}`, action: 'noop' })
    }
    rows.push({ label: 'Back to session', action: 'more-back' })
    selectedRow = 0
    status = 'RUNNER TOOLS'
    await redraw()
  }
}

async function refreshDevices(): Promise<void> {
  const token = ++navigationToken
  const hosts = runtimeHostDevices()
  screen = 'devices'
  listPage = 0
  activeDevice = undefined
  if (!hosts.length) {
    devices = []
    rows = []
    status = 'SETUP REQUIRED  ·  PAIR A RUNTIME'
    await redraw()
    updatePhoneUI(true)
    return
  }
  status = 'Scanning the net...'
  devices = hosts
  rows = hosts.map((host) => ({ label: `${host.name}  /  ${host.ip}   ···`, action: 'device', value: host.name }))
  updatePhoneUI(true)
  await redraw()
  const probes = await Promise.all(hosts.map(async (host) => {
    try {
      const data = await requestJson(host, '/api/v1/devices', { method: 'GET', timeoutMs: 4500 }) as { devices?: Array<{ name: string; ip: string; dnsName?: string; os?: string; online: boolean }> }
      return { host, reachable: true, peers: data.devices ?? [] }
    } catch {
      return { host, reachable: false, peers: [] as Array<{ name: string; ip: string; dnsName?: string; os?: string; online: boolean }> }
    }
  }))
  if (token !== navigationToken) return
  const peerMap = new Map<string, { name: string; ip: string; dnsName?: string; os?: string; online: boolean }>()
  const runtimeHostByPeer = new Map<string, Device>()
  for (const probe of probes) {
    const runtimePeer = probe.peers[0]
    if (probe.reachable && runtimePeer) runtimeHostByPeer.set(runtimePeer.name.toLowerCase(), probe.host)
    for (const peer of probe.peers) {
      const key = peer.name.toLowerCase()
      const previous = peerMap.get(key)
      if (!previous || peer.online) peerMap.set(key, peer)
    }
  }
  for (const host of hosts) {
    const hasReachableRuntime = probes.some((probe) => probe.host.name === host.name && probe.reachable && probe.peers.length > 0)
    if (!hasReachableRuntime && !peerMap.has(host.name.toLowerCase())) peerMap.set(host.name.toLowerCase(), { name: host.name, ip: host.ip, dnsName: `${host.name}.tailnet.local`, os: 'linux', online: false })
  }
  const hostAvailability = new Map(probes.map((probe) => [probe.host.name, probe.reachable]))
  const hostOrder = new Map(hosts.map((host, index) => [host.name, index]))
  const controller = hosts.find((host) => hostAvailability.get(host.name))
  devices = [...peerMap.values()]
    .sort((a, b) => (hostOrder.get(a.name.toLowerCase()) ?? hosts.length) - (hostOrder.get(b.name.toLowerCase()) ?? hosts.length) || a.name.localeCompare(b.name))
    .map((peer) => {
      const host = hosts.find((item) => item.name.toLowerCase() === peer.name.toLowerCase()) ?? runtimeHostByPeer.get(peer.name.toLowerCase())
      return {
        name: peer.name,
        ip: peer.ip || host?.ip || 'IP unavailable',
        sshHost: peer.dnsName || (host ? `${host.name}.tailnet.local` : undefined),
        os: peer.os,
        sshEligible: !peer.os || /^(linux|darwin|macos)$/i.test(peer.os),
        online: peer.online,
        baseUrl: host?.baseUrl ?? controller?.baseUrl ?? '',
        token: host?.token ?? controller?.token,
        available: Boolean(host && peer.online && hostAvailability.get(host.name)),
        checking: false,
        capriHost: Boolean(host),
        configuredName: host?.name,
        controllerName: host ? undefined : controller?.name,
      }
    })
  const fallbackDevice = devices.find((device) => device.name === settings.defaultDevice && device.available) ?? devices.find((device) => device.available)
  if (fallbackDevice) settings = { ...settings, defaultDevice: fallbackDevice.name }
  rows = devices.map((device) => ({
    label: `${device.online ? '●' : '○'}  ${device.name.padEnd(14)} ${device.ip}${device.available ? '' : '   NO DECK'}`,
    action: 'device',
    value: device.name,
  }))
  status = devices.some((device) => device.available) ? 'Jack into a deck' : 'No deck reachable'
  selectedRow = Math.min(selectedRow, Math.max(0, rows.length - 1))
  await redraw()
  void refreshPhoneCatalog()
}

async function openSessionChoice(): Promise<void> {
  if (!activeDevice) return
  const token = ++navigationToken
  const deviceName = activeDevice.name
  screen = 'resume'
  listPage = 0
  rows = []
  selectedRow = 0
  status = 'LOADING SAVED SESSIONS'
  await redraw()
  let loadError = ''
  try {
    const result = await requestJson(activeDevice, '/api/v1/sessions') as { sessions?: SessionInfo[] }
    sessions = (result.sessions ?? []).map((session) => ({ ...session, needsApproval: sessionNeedsApproval(session.id, session.needsApproval) }))
  } catch (error) {
    sessions = []
    loadError = error instanceof Error ? error.message : 'Could not load saved sessions'
  }
  if (token !== navigationToken || activeDevice?.name !== deviceName) return
  rows = [
    { label: '[+] NEW SESSION', action: 'new_session' },
    ...sortSessions(sessions).map((session) => ({
      label: session.title,
      action: 'session',
      value: session.id,
      detail: session.cwd || activeDevice?.name || '',
      activity: relativeActivity(session.updatedAt),
      approval: Boolean(session.needsApproval || (pendingApproval && activeSavedSessionId === session.id)),
    })),
  ]
  if (sessions.length === 0 && loadError) rows.push({ label: 'RETRY SESSION LIST', action: 'retry-sessions' })
  selectedRow = 0
  status = loadError ? `COULD NOT LOAD SESSIONS` : `${sessions.length} SAVED SESSION${sessions.length === 1 ? '' : 'S'}`
  await redraw()
}

async function refreshPhoneCatalog(): Promise<void> {
  const available = devices.filter((device) => device.available)
  const results = await Promise.all(available.map(async (device) => {
    try {
      const [agentData, sessionData] = await Promise.all([
        requestJson(device, '/api/v1/agents') as Promise<{ agents?: Agent[] }>,
        requestJson(device, '/api/v1/sessions') as Promise<{ sessions?: SessionInfo[] }>,
      ])
      return {
        device,
        agents: agentData.agents ?? [],
        sessions: (sessionData.sessions ?? []).map((session) => ({ ...session, needsApproval: sessionNeedsApproval(session.id, session.needsApproval) })),
      }
    } catch {
      return { device, agents: [] as Agent[], sessions: [] as SessionInfo[] }
    }
  }))
  phoneAgentsByDevice = Object.fromEntries(results.map(({ device, agents: deviceAgents }) => [device.name, deviceAgents]))
  phoneSessionsByDevice = Object.fromEntries(results.map(({ device, sessions: deviceSessions }) => [device.name, sortSessions(deviceSessions)]))
  for (const device of devices) {
    phoneAgentsByDevice[device.name] ??= []
    phoneSessionsByDevice[device.name] ??= []
    phoneModelsByDevice[device.name] ??= {}
  }
  updatePhoneUI(true)
}

async function loadPhoneModels(deviceName: string, agent: string): Promise<void> {
  const device = devices.find((item) => item.name === deviceName)
  if (!device?.available || !agent) return
  try {
    const data = await requestJson(device, `/api/v1/models?agent=${encodeURIComponent(agent)}`, { timeoutMs: 30000 }) as { models?: string[] }
    phoneModelsByDevice = {
      ...phoneModelsByDevice,
      [device.name]: { ...phoneModelsByDevice[device.name], [agent]: data.models ?? [] },
    }
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not load model list'
  }
  updatePhoneUI(true)
}

async function phoneStartSession(deviceName: string, agent: string, model: string): Promise<void> {
  const device = devices.find((item) => item.name === deviceName)
  if (!device?.available) {
    status = `${deviceName} is offline`
    updatePhoneUI(true)
    return
  }
  activeTargetDevice = undefined
  activeDevice = device
  agents = phoneAgentsByDevice[device.name] ?? []
  sessions = phoneSessionsByDevice[device.name] ?? []
  const preferred = model || settings.defaultModels[`${device.name}:${agent}`] || FAST_AGENT_MODELS[agent] || ''
  await startSession(agent, preferred)
}

async function phoneResumeSession(deviceName: string, session: SessionInfo, runtime: string): Promise<void> {
  const device = devices.find((item) => item.name === deviceName)
  if (!device?.available) {
    status = `${deviceName} is offline`
    updatePhoneUI(true)
    return
  }
  activeDevice = device
  activeTargetDevice = undefined
  agents = phoneAgentsByDevice[device.name] ?? []
  sessions = phoneSessionsByDevice[device.name] ?? []
  void loadPhoneModels(device.name, session.agent)
  await startSession(session.agent, '', session.id, runtime)
}

async function phoneStartTerminal(deviceName: string): Promise<void> {
  const device = devices.find((item) => item.name === deviceName)
  if (!device) {
    status = `${deviceName} is offline`
    updatePhoneUI(true)
    return
  }
  if (device.available) {
    activeDevice = device
    activeTargetDevice = undefined
  } else {
    const username = settings.sshTargets[device.name]
    const controller = devices.find((item) => item.name === device.controllerName && item.available)
    if (!device.online || !device.sshHost || !username || !controller) {
      status = `${deviceName} needs an online Tailscale SSH target and reachable controller`
      updatePhoneUI(true)
      return
    }
    activeDevice = controller
    activeTargetDevice = device
  }
  await startTerminal()
}

async function phoneSendInput(deviceName: string, text: string, terminal: boolean): Promise<void> {
  const selected = devices.find((item) => item.name === deviceName)
  const device = activeTargetDevice?.name === deviceName ? activeSessionDevice : selected?.available ? selected : undefined
  if (!device || !activeSession) {
    status = 'No active Capri session is attached'
    updatePhoneUI(true)
    return
  }
  activeDevice = device
  try {
    await sendInput(text, terminal)
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not send input'
    updatePhoneUI(true)
    await redraw()
  }
}

async function phoneSendTerminalKey(deviceName: string, key: string): Promise<void> {
  const selected = devices.find((item) => item.name === deviceName)
  const device = activeTargetDevice?.name === deviceName ? activeSessionDevice : selected?.available ? selected : undefined
  if (!device || !activeSession || activeSession.agent !== 'terminal') return
  const sequences: Record<string, string> = { 'ctrl-c': '\u0003', 'ctrl-d': '\u0004', tab: '\t', escape: '\u001b' }
  const sequence = sequences[key]
  if (!sequence) return
  try {
    await postSessionInput(device, activeSession.id, sequence)
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not send command'
    updatePhoneUI(true)
  }
}

async function phoneDisconnect(): Promise<void> {
  const session = activeSession
  const device = activeSessionDevice
  if (!session || !device) return
  streamAbort?.abort()
  sendInFlight = false
  status = 'Jacking out...'
  updatePhoneUI(true)
  try {
    await requestJson(device, `/api/v1/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' })
    status = session.agent === 'terminal' ? 'Terminal disconnected' : 'Session ended'
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not disconnect'
  }
  activeSession = undefined
  pendingResumeSession = undefined
  writeRuntimeSession(activeDevice?.name ?? '', activeSavedSessionId)
  activeSavedSessionId = ''
  activeSessionDevice = undefined
  activeTargetDevice = undefined
  pendingApproval = undefined
  pendingInput = undefined
  lastInputPrompt = ''
  setAgentTranscript('')
  setSessionLoading(false)
  stopAgentScreenHistory()
  agentScreenHistory = []
  lastAgentScreen = ''
  updatePhoneUI(true)
  await redraw()
}

async function phoneChangeModel(deviceName: string, model: string): Promise<void> {
  const device = activeSessionDevice ?? devices.find((item) => item.name === deviceName)
  if (!device || !activeSession || activeSession.agent === 'terminal') return
  activeDevice = device
  try {
    await requestJson(device, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/model`, { method: 'POST', body: { model } })
    activeModel = model
    status = `Model changed to ${model || 'deck default'}`
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not change model'
  }
  updatePhoneUI(true)
}

async function phoneApprove(choice: string): Promise<void> {
  const device = activeSessionDevice
  if (!device || !activeSession || !pendingApproval) return
  try {
    const response = await requestJson(device, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/approval`, {
      method: 'POST',
      body: { choice },
    }) as { accepted?: boolean }
    if (!response.accepted) throw new Error('Approval denied')
    pendingApproval = undefined
    pendingInput = undefined
    lastInputPrompt = ''
    setAgentTranscript('')
    clearSavedApproval()
    status = `Approval sent: ${choice}`
  } catch (error) {
    status = error instanceof Error ? error.message : 'Could not send approval'
  }
  updatePhoneUI(true)
  await redraw()
}

async function phoneInputChoice(choice: string): Promise<void> {
  if (!pendingInput) return
  await answerInteractiveChoice(choice)
}

async function selectDevice(name: string): Promise<void> {
  const device = devices.find((item) => item.name === name)
  if (!device) return
  if (!device.available) {
    status = `${device.name} is offline or the deck is cold`
    await redraw()
    return
  }
  activeDevice = device
  activeTargetDevice = undefined
  await openSessionChoice()
}

async function showAgents(): Promise<void> {
  if (!activeDevice) return
  const token = ++navigationToken
  const deviceName = activeDevice.name
  screen = 'new_agent'
  listPage = 0
  rows = [{ label: 'LOADING AGENTS...', action: 'noop' }]
  selectedRow = 0
  status = 'SELECT AGENT'
  await redraw()
  let loadError = ''
  try {
    const result = await requestJson(activeDevice, '/api/v1/agents') as { agents?: Agent[] }
    agents = result.agents ?? []
  } catch (error) {
    agents = []
    loadError = error instanceof Error ? error.message : 'Could not load agent binaries'
  }
  if (token !== navigationToken || activeDevice?.name !== deviceName) return
  rows = agents.filter((agent) => agent.available).map((agent) => ({
    label: agent.name,
    action: 'agent',
    value: agent.id,
  }))
  if (rows.length === 0) rows = [{ label: loadError ? 'Retry agent list' : 'No agent binaries found', action: loadError ? 'retry-agents' : 'noop' }]
  if (loadError) status = `Could not load agents: ${loadError}`
  selectedRow = 0
  await redraw()
}

async function openModels(agent: Agent, mode: 'new' | 'change' | 'view' = 'view'): Promise<void> {
  if (!activeDevice) {
    screen = 'devices'
    status = 'LINK A DECK BEFORE MODELS'
    await redraw()
    return
  }
  activeAgent = agent
  modelMode = mode
  modelReturnScreen = screen
  screen = 'new_session'
  listPage = 0
  rows = [{ label: 'LOADING MODELS...', action: 'noop' }]
  selectedRow = 0
  status = `${agent.name} models`
  // Repaint before the request: a slow model list used to look like the menu
  // item did nothing at all.
  await redraw()
  try {
    const result = await requestJson(activeDevice, `/api/v1/models?agent=${encodeURIComponent(agent.id)}`, { timeoutMs: 30000 }) as { models?: string[] }
    modelChoices = ['Default', ...(result.models ?? [])]
    activeModel = settings.defaultModels[`${activeDevice.name}:${agent.id}`] ?? ''
  } catch {
    modelChoices = ['Default']
    status = 'Could not load model list'
  }
  rows = modelChoices.map((model) => ({ label: model, action: 'model', value: model === 'Default' ? '' : model }))
  selectedRow = 0
  await redraw()
}

async function chooseAgentForModels(): Promise<void> {
  if (!activeDevice) {
    screen = 'devices'
    status = 'LINK A DECK BEFORE MODELS'
    await redraw()
    return
  }
  modelMode = 'view'
  await showAgents()
  status = 'Pick an agent'
  await redraw()
}

async function openSessions(): Promise<void> {
  if (!activeDevice) return
  const token = ++navigationToken
  const deviceName = activeDevice.name
  screen = 'resume'
  listPage = 0
  rows = []
  selectedRow = 0
  status = 'Scanning saved sessions...'
  await redraw()
  let loadError = ''
  try {
    const result = await requestJson(activeDevice, '/api/v1/sessions') as { sessions?: SessionInfo[] }
    sessions = (result.sessions ?? []).map((session) => ({ ...session, needsApproval: sessionNeedsApproval(session.id, session.needsApproval) }))
  } catch (error) {
    sessions = []
    loadError = error instanceof Error ? error.message : 'Could not load saved sessions'
  }
  if (token !== navigationToken || activeDevice?.name !== deviceName) return
  rows = [
    { label: '[+] NEW SESSION', action: 'new_session' },
    ...sortSessions(sessions).map((session) => ({
      label: session.title,
      action: 'session',
      value: session.id,
      detail: session.cwd || activeDevice?.name || '',
      activity: relativeActivity(session.updatedAt),
      approval: Boolean(session.needsApproval || (pendingApproval && activeSession?.id === session.id)),
    })),
  ]
  if (sessions.length === 0 && loadError) rows.push({ label: 'RETRY SESSION LIST', action: 'retry-sessions' })
  selectedRow = 0
  status = loadError ? `Could not load sessions: ${loadError}` : `${sessions.length} saved session${sessions.length === 1 ? '' : 's'}`
  await redraw()
}

async function showRuntimes(session: SessionInfo): Promise<void> {
  pendingResumeSession = session
  const choices = runtimeChoices(session)
  if (choices.length > 1) {
    rows = choices.map((choice) => ({
      label: choice.label,
      detail: choice.detail,
      action: 'runtime',
      value: choice.runtime,
    }))
    screen = 'runtimes'
    status = 'PICK CLAUDE OR NCLAUDE'
    selectedRow = 0
    await redraw()
    return
  }
  activeRuntime = choices[0].runtime
  await startSession(session.agent, '', session.id, activeRuntime)
}

async function startSession(agent: string, model: string, resumeID = '', runtime = agent, forceResume = false, conflictRetried = false): Promise<void> {
  if (!activeDevice) return
  sendInFlight = false
  loadedHistoryLines = []
  pendingResumeSession = undefined
  if (resumeID && !activeSession && !forceResume) {
    const savedRuntime = readRuntimeSession(activeDevice.name, resumeID)
    if (savedRuntime) {
      activeSession = { id: savedRuntime, agent, title: sessions.find((item) => item.id === resumeID)?.title ?? agentLabel(agent), runtime }
      activeSavedSessionId = resumeID
      if (!(await loadSessionHistory(activeDevice, agent, resumeID))) {
        setAgentTranscript(readChatTranscript(activeDevice.name, resumeID))
      }
      agentTerminal.reset()
      chatHistory = [{ kind: 'sys', text: `${agentLabel(agent)}  /  ${activeDevice.name}`, timestamp: Date.now() }]
      setSessionLoading(!agentTranscript && !loadedHistoryLines.length)
      activeSessionDevice = activeDevice
      activeAgent = agents.find((item) => item.id === agent) ?? { id: agent, name: agentLabel(agent), available: true }
      screen = 'chat'
      status = 'RESUMING SESSION...'
      markSessionAttached()
      await redraw()
      stopAgentScreenHistory()
      agentScreenHistory = []
      lastAgentScreen = ''
      startAgentScreenHistory()
      startOutputStream(savedRuntime, activeDevice, () => {
        writeRuntimeSession(activeDevice?.name ?? '', resumeID)
        activeSession = undefined
        activeSavedSessionId = ''
        activeSessionDevice = undefined
        void startSession(agent, model, resumeID, runtime, true)
      })
      return
    }
  }
  if (resumeID && activeSession && !forceResume) {
    if (activeSavedSessionId === resumeID) {
      activeSessionDevice = activeSessionDevice ?? activeDevice
      activeAgent = agents.find((item) => item.id === activeSession!.agent) ?? { id: activeSession.agent, name: agentLabel(activeSession.agent), available: true }
      screen = 'chat'
      status = 'RESUMING SESSION...'
      await redraw()
      startAgentScreenHistory()
      startOutputStream(activeSession.id, activeSessionDevice, () => {
        void (async () => {
          try {
            await requestJson(activeSessionDevice ?? activeDevice!, `/api/v1/sessions/${encodeURIComponent(activeSession?.id ?? '')}`, { method: 'DELETE' })
          } catch {
            // The saved process may already be gone; the resume request can still recreate it.
          }
          activeSession = undefined
          activeSavedSessionId = ''
          activeSessionDevice = undefined
          await startSession(agent, model, resumeID, runtime, true)
        })()
      })
      return
    }
    try {
      await requestJson(activeSessionDevice ?? activeDevice, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}`, { method: 'DELETE' })
    } catch {
      // Continue the switch; the resume request below will report a real failure.
    }
    streamAbort?.abort()
    activeSession = undefined
    writeRuntimeSession(activeSessionDevice?.name ?? activeDevice?.name ?? '', activeSavedSessionId)
    activeSavedSessionId = ''
    activeSessionDevice = undefined
  }
  if (!model) model = settings.defaultModels[`${activeDevice.name}:${agent}`] || FAST_AGENT_MODELS[agent] || ''
  streamAbort?.abort()
  status = resumeID ? 'Opening saved session...' : 'Jacking in...'
  setSessionLoading(true)
  activeAgent = agents.find((item) => item.id === agent) ?? { id: agent, name: agentLabel(agent), available: true }
  activeTargetDevice = undefined
  activeRuntime = runtime
  activeSession = {
    id: `pending:${Date.now()}`,
    agent,
    title: sessions.find((item) => item.id === resumeID)?.title ?? agentLabel(agent),
    runtime,
  }
  activeSavedSessionId = resumeID
  activeSessionDevice = activeDevice
  screen = 'chat'
  try {
    const createRequest = requestJson(activeDevice, '/api/v1/sessions', {
      method: 'POST',
      body: { agent, runtime, model, resume_id: resumeID, cwd: sessions.find((item) => item.id === resumeID)?.cwd },
    }) as Promise<{ id: string; session_id?: string; title?: string }>
    await redraw()
    const created = await createRequest
    activeSession = { id: created.id, agent, title: created.title ?? agentLabel(agent), runtime }
    activeSavedSessionId = resumeID
    if (resumeID) writeRuntimeSession(activeDevice.name, resumeID, created.id)
    else rememberEphemeralRuntime(activeDevice.name, created.id)
    activeSession.id = created.id
    activeSessionDevice = activeDevice
    activeAgent = { ...activeAgent, id: agent }
    activeModel = model
    agentTerminal.reset()
    if (!(resumeID && await loadSessionHistory(activeDevice, agent, resumeID))) {
      setAgentTranscript(readChatTranscript(activeDevice.name, resumeID))
    }
    markSessionAttached()
    stopAgentScreenHistory()
    agentScreenHistory = []
    lastAgentScreen = ''
    startAgentScreenHistory()
    chatHistory = [{ kind: 'sys', text: `${agentLabel(agent)}  /  ${activeDevice.name}`, timestamp: Date.now() }]
    chatOffset = 0
    chatAutoFollowing = true
    terminalOffset = 0
    terminalText = ''
    screen = 'chat'
    status = 'LIVE  ·  TAP TO TALK'
    await redraw()
    startOutputStream(created.id, activeDevice)
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    const capacityConflict = /close a session|session limit|maximum.*session/i.test(message)
    if ((forceResume || capacityConflict) && !conflictRetried) {
      try {
        await closeKnownRuntimeSessions(activeDevice)
        await startSession(agent, model, resumeID, runtime, true, true)
        return
      } catch {
        // Fall through to the original error if the conflict cannot be cleared.
      }
    }
    const failure = error instanceof Error ? error.message : 'Jack-in failed'
    setSessionLoading(false)
    stopAgentScreenHistory()
    agentScreenHistory = []
    lastAgentScreen = ''
    activeSession = undefined
    activeSavedSessionId = ''
    activeSessionDevice = undefined
    let returnScreen: Screen
    if (resumeID) {
      writeRuntimeSession(activeDevice.name, resumeID)
      returnScreen = 'resume'
      rows = [
        { label: '[+] NEW SESSION', action: 'new_session' },
        ...sortSessions(sessions).map((session) => ({
          label: session.title,
          action: 'session',
          value: session.id,
          detail: session.cwd || activeDevice?.name || '',
          activity: relativeActivity(session.updatedAt),
          approval: Boolean(session.needsApproval),
        })),
      ]
    } else {
      returnScreen = 'new_agent'
    }
    showError(failure, returnScreen)
  }
}

async function startTerminal(): Promise<void> {
  if (!activeDevice) return
  streamAbort?.abort()
  status = 'Opening secure shell...'
  await redraw()
  try {
    const target = activeTargetDevice
    const created = await requestJson(activeDevice, '/api/v1/terminal', {
      method: 'POST',
      body: target ? { target: target.sshHost ?? target.name, username: settings.sshTargets[target.name] } : {},
    }) as { id: string; title?: string }
    activeSession = { id: created.id, agent: 'terminal', title: created.title ?? `Terminal / ${target?.name ?? activeDevice.name}` }
    activeSessionDevice = activeDevice
    activeModel = ''
    agentTerminal.reset()
    setAgentTranscript('')
    setSessionLoading(false)
    stopAgentScreenHistory()
    terminalText = `${target ? 'Tailscale SSH' : 'Capri shell'}  /  ${target?.name ?? activeDevice.name}\n`
    screen = 'terminal'
    status = 'LIVE  ·  TAP TO TALK'
    await redraw()
    startOutputStream(created.id, activeDevice)
  } catch (error) {
    showError(error instanceof Error ? error.message : 'Could not open terminal', 'devices')
  }
}

function startOutputStream(sessionID: string, device: Device | undefined = activeDevice, onMissing?: () => void): void {
  if (!device) return
  streamAbort?.abort()
  streamAbort = new AbortController()
  const streamDevice = device
  void (async () => {
    try {
      const response = await request(streamDevice, `/api/v1/sessions/${encodeURIComponent(sessionID)}/events`, {
        method: 'GET',
        signal: streamAbort!.signal,
      })
      if (!response.ok) {
        if (response.status === 404 && onMissing) {
          onMissing()
          return
        }
        throw new Error(`Stream returned ${response.status}`)
      }
      if (!response.body) throw new Error('Session stream has no body')
      markSessionAttached()
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        const blocks = pending.split('\n\n')
        pending = blocks.pop() ?? ''
        for (const block of blocks) {
          const dataLine = block.split('\n').find((line) => line.startsWith('data:'))
          if (!dataLine) continue
          try {
            const decoded = JSON.parse(dataLine.slice(5).trim()) as string | { text?: string; done?: boolean; approval?: Approval | null }
            const payload = typeof decoded === 'string' ? { text: decoded } : decoded
            if (typeof payload.text === 'string') enqueueOutput(payload.text)
            if (payload.approval) showApproval(payload.approval)
            else if (payload.approval === null) pendingApproval = undefined
            if (payload.done) status = 'SESSION CLOSED'
          } catch {
            // Ignore an incomplete event frame.
          }
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      setSessionLoading(false)
      showError(`Session stream failed: ${error instanceof Error ? error.message : 'connection lost'}`, screen)
    }
  })()
}

function enqueueOutput(text: string): void {
  if (activeSession?.agent !== 'terminal') {
    // Keep the raw stream: cursor moves carried by it are applied by
    // AgentOutput, so redrawn lines stay readable instead of being glued.
    agentTranscript = `${agentTranscript}${text}`.slice(-8_000_000)
    agentOutput.feed(text)
    agentTerminal.feed(text)
    if (settings.autoScroll && chatAutoFollowing) chatOffset = 0
    typewriterQueue.push(text)
    scheduleTypewriter()
    return
  }
  const clean = sanitizeOutput(text)
  if (screen === 'terminal') {
    terminalText = appendTerminal(terminalText, clean)
    if (settings.autoScroll) terminalOffset = 0
  } else {
    appendChatText(clean)
    if (settings.autoScroll && chatAutoFollowing) chatOffset = 0
  }
  typewriterQueue.push(clean)
  scheduleTypewriter()
}

// Reveal agent output line-by-line on the lens so it feels like it's typing
// out (ocuclaw-style) instead of dumping the whole chunk at once.
function scheduleTypewriter(): void {
  if (typewriterTimer !== undefined) return
  typewriterTimer = window.setTimeout(() => {
    typewriterTimer = undefined
    drainTypewriter()
  }, TYPEWRITER_MS)
}

function drainTypewriter(): void {
  if (!typewriterQueue.length) return
  // Take everything currently queued, join, split into lines, reveal one line.
  const pending = typewriterQueue.splice(0).join('')
  const lines = pending.split('\n')
  // If the chunk doesn't end with a newline, the last fragment stays in the
  // queue for the next tick (it's a partial line, not a complete one yet).
  const complete = pending.endsWith('\n') ? lines : lines.slice(0, -1)
  const remainder = pending.endsWith('\n') ? '' : lines[lines.length - 1]
  if (remainder) typewriterQueue.unshift(remainder)
  if (complete.length) {
    const line = complete.shift()!
    // Reveal this line by appending to the visible transcript used for display.
    typewriterReveal(line)
  }
  if (complete.length || typewriterQueue.length) {
    // More lines (or a partial remainder) still to reveal — schedule next tick.
    typewriterQueue.unshift(...complete)
    scheduleTypewriter()
  }
}

// Called once per revealed line: append to visible transcript and repaint.
function typewriterReveal(line: string): void {
  revealedLineCount += 1
  if (activeSession?.agent !== 'terminal') {
    // The raw stream is already in agentTranscript; this is display-only pacing.
    void renderLive()
    return
  }
  if (screen === 'terminal') {
    terminalText = appendTerminal(terminalText, line + '\n')
    if (settings.autoScroll) terminalOffset = 0
  } else {
    appendChatText(line + '\n')
    if (settings.autoScroll && chatAutoFollowing) chatOffset = 0
  }
  void renderLive()
}

function showApproval(approval: Approval): void {
  const rawPrompt = approval.prompt.trim()
  const numbered = rawPrompt.match(/(?:^|\s)1\.\s*(.*?)\s+2\.\s*(.*?)\s+3\.\s*(.*?)(?:\s+\(esc\)|$)/i)
  const dynamicOptions = numbered ? [
    { id: 'once', label: numbered[1].trim() },
    { id: 'always', label: numbered[2].trim() },
    { id: 'deny', label: numbered[3].trim() },
  ] : approval.options
  const optionStart = rawPrompt.search(/\s+1\.\s/i)
  const beforeOptions = optionStart >= 0 ? rawPrompt.slice(0, optionStart) : rawPrompt
  const lastPrompt = beforeOptions.lastIndexOf('$')
  const commandMatch = lastPrompt >= 0 ? beforeOptions.slice(lastPrompt + 1) : beforeOptions
  const command = commandMatch.trim()
    || rawPrompt.replace(/^.*?(?:run|execute|executing)\s*:\s*/i, '').trim()
  const prompt = command && command !== rawPrompt ? `$ ${command}` : rawPrompt.startsWith('$') ? rawPrompt : `$ ${rawPrompt}`
  pendingApproval = {
    ...approval,
    options: dynamicOptions,
    prompt,
  }
  if (activeSavedSessionId) {
    setSavedApproval(activeSavedSessionId, true)
    sessions = sessions.map((session) => session.id === activeSavedSessionId ? { ...session, needsApproval: true } : session)
    if (activeDevice) {
      phoneSessionsByDevice = {
        ...phoneSessionsByDevice,
        [activeDevice.name]: (phoneSessionsByDevice[activeDevice.name] ?? []).map((session) => session.id === activeSavedSessionId ? { ...session, needsApproval: true } : session),
      }
    }
  }
  if (activeSavedSessionId && rows.length) {
    rows = rows.map((row) => row.value === activeSavedSessionId ? { ...row, approval: true } : row)
  }
  if (screen !== 'approval') approvalReturnScreen = screen
  screen = 'approval'
  rows = approval.options.map((option) => ({ label: option.label, action: 'approval', value: option.id }))
  selectedRow = 0
  status = `APPROVAL NEEDED  /  ${agentLabel(approval.agent)}`
  void redraw()
}

function clearSavedApproval(): void {
  if (!activeSavedSessionId) return
  setSavedApproval(activeSavedSessionId, false)
  sessions = sessions.map((session) => session.id === activeSavedSessionId ? { ...session, needsApproval: false } : session)
  if (activeSessionDevice) {
    phoneSessionsByDevice = {
      ...phoneSessionsByDevice,
      [activeSessionDevice.name]: (phoneSessionsByDevice[activeSessionDevice.name] ?? []).map((session) => session.id === activeSavedSessionId ? { ...session, needsApproval: false } : session),
    }
  }
}

function appendChatText(text: string): void {
  const last = chatHistory.at(-1)
  if (last?.kind === 'out') last.text += text
  else chatHistory.push({ kind: 'out', text, timestamp: Date.now() })
  if (chatHistory.length > maxChatHistory()) chatHistory.splice(0, chatHistory.length - maxChatHistory())
}

const HISTORY_REFRESH_MS = 1200
const CONFIRM_ATTEMPTS = 12

function startAgentScreenHistory(): void {
  stopAgentScreenHistory()
  screenHistoryTimer = window.setInterval(() => {
    if (!activeSession || !['chat', 'approval', 'review'].includes(screen)) {
      stopAgentScreenHistory()
      return
    }
    const screenText = agentOutput.text() || agentTerminal.text()
    const current = presentAgentScreen(screenText)
    if (sessionLoading && current.response) setSessionLoading(false)
    if (current.action) {
      status = current.action
      // Track real tool actions separately from "Working"/"Loading" status.
      // findAction returns "RUNNING: Working..." for idle lines; ignore those.
      if (/^(?:RUNNING|TOOL DONE):\s*(?!WORKING|LOADING)/i.test(current.action)) {
        latestToolAction = current.action
      }
    } else if (!pendingApproval && screen === 'chat') {
      status = 'LIVE  ·  TAP TO TALK'
      latestToolAction = ''
    }
    const interactive = detectInteractivePrompt(screenText)
    if (interactive && interactive.prompt !== lastInputPrompt && !pendingApproval && activeSession) {
      showInteractivePrompt(interactive)
    }
    if (current.response && current.response !== lastAgentScreen) {
      // Working/Loading updates change every poll cycle (elapsed time). Keep only
      // the latest one as the live agent line — don't accumulate them in history.
      const isWorkingLoading = /^(?:Working|Loading)\s*\(/i.test(current.response)
      const lastWasWorkingLoading = lastAgentScreen && /^(?:Working|Loading)\s*\(/i.test(lastAgentScreen)
      if (!isWorkingLoading && lastAgentScreen) {
        agentScreenHistory.push(lastAgentScreen)
        if (agentScreenHistory.length > 60) agentScreenHistory.splice(0, agentScreenHistory.length - 60)
      } else if (lastWasWorkingLoading && !isWorkingLoading) {
        // Transition from Working to a real message: push the last Working line once.
        agentScreenHistory.push(lastAgentScreen)
        if (agentScreenHistory.length > 60) agentScreenHistory.splice(0, agentScreenHistory.length - 60)
      }
      lastAgentScreen = current.response
    }
    if (settings.autoScroll && chatAutoFollowing) chatOffset = 0
    writeChatTranscript(activeSessionDevice?.name ?? activeDevice?.name ?? '', activeSavedSessionId, agentTranscript)
    updatePhoneUI()
  }, 700)
  startSessionHistoryRefresh()
}

function startSessionHistoryRefresh(): void {
  stopSessionHistoryRefresh()
  historyRefreshTimer = window.setInterval(() => {
    if (!activeSession || !activeSavedSessionId || !activeSessionDevice) return
    if (!['chat', 'approval', 'review'].includes(screen)) return
    void refreshSessionHistory()
  }, HISTORY_REFRESH_MS)
}

function stopSessionHistoryRefresh(): void {
  if (historyRefreshTimer !== undefined) window.clearInterval(historyRefreshTimer)
  historyRefreshTimer = undefined
}

function stopConfirmationTimer(): void {
  if (confirmationTimer !== undefined) window.clearTimeout(confirmationTimer)
  confirmationTimer = undefined
  confirmationAttempts = 0
}

function updateStatusFromHistory(lines: string[]): void {
  if (!pendingConfirmationText || !activeSession) return
  if (!historyHasTurn(lines, 'YOU>', pendingConfirmationText)) return
  const replied = historyReplyAfterUser(lines, pendingConfirmationText)
  const label = activeSession.title.slice(0, 24)
  if (replied) {
    if (/^(?:ACCEPTED|QUEUED|WAIT|UNCONFIRMED|SENT|REPLY)\b/.test(status)) status = `REPLY  ·  ${label}`
    pendingConfirmationText = ''
    pendingSentAt = 0
    stopConfirmationTimer()
    return
  }
  // The user turn is saved but the assistant has not answered yet. Keep the
  // pending text so the next refresh can detect the reply, and tick a clock so
  // the lens never looks frozen during a slow model turn.
  pendingState = 'WAIT'
  if (/^(?:ACCEPTED|QUEUED|WAIT|UNCONFIRMED|SENT|REPLY)\b/.test(status)) {
    const seconds = Math.max(0, Math.floor((Date.now() - pendingSentAt) / 1000))
    status = `WAIT ${seconds}s  ·  ${label}`
  }
  stopConfirmationTimer()
}

async function refreshSessionHistory(): Promise<void> {
  if (historyRefreshInFlight) return
  const session = activeSession
  const device = activeSessionDevice
  const savedID = activeSavedSessionId
  if (!session || !device || !savedID || session.agent === 'terminal') return
  historyRefreshInFlight = true
  let lines: string[] | undefined
  try {
    lines = await fetchSessionHistory(device, session.agent, savedID)
  } finally {
    historyRefreshInFlight = false
  }
  if (!lines) return
  // Discard a response that arrived after the user switched sessions.
  if (activeSession?.id !== session.id || activeSavedSessionId !== savedID || activeSessionDevice?.name !== device.name) return
  const changed = historySignature(lines) !== historySignature(loadedHistoryLines)
  const statusBefore = status
  applySessionHistory(lines, false)
  updateStatusFromHistory(lines)
  if (changed || status !== statusBefore) {
    updatePhoneUI(true)
    renderLive(true)
  }
}

function scheduleHistoryConfirmation(): void {
  stopConfirmationTimer()
  const tick = (): void => {
    confirmationAttempts += 1
    void refreshSessionHistory().then(() => {
      if (!pendingConfirmationText) return
      // A saved transcript is the only delivery proof. If it never appears,
      // stop advertising QUEUED forever: the harness may be parked on a
      // selector that swallowed the text.
      if (confirmationAttempts >= CONFIRM_ATTEMPTS) {
        pendingState = 'UNCONFIRMED'
        status = 'UNCONFIRMED  ·  CHECK HARNESS'
        void redraw()
        return
      }
      confirmationTimer = window.setTimeout(tick, 1100)
    })
  }
  confirmationTimer = window.setTimeout(tick, 650)
}

function showInteractivePrompt(prompt: InteractivePrompt): void {
  pendingInput = prompt
  lastInputPrompt = prompt.prompt
  if (screen !== 'approval') approvalReturnScreen = screen
  screen = 'approval'
  rows = prompt.options.map((option) => ({ label: option.label, action: 'input-option', value: option.id }))
  selectedRow = 0
  status = 'INPUT NEEDED  ·  SELECT AN OPTION'
  void redraw()
}

function stopAgentScreenHistory(): void {
  if (screenHistoryTimer !== undefined) window.clearInterval(screenHistoryTimer)
  screenHistoryTimer = undefined
  stopSessionHistoryRefresh()
  stopConfirmationTimer()
}

function appendTerminal(current: string, text: string): string {
  let value = current + text
  value = value.replace(/\r(?!\n)/g, '\n')
  const lines = value.split('\n')
  const maxLines = settings.verbosity === 'concise' ? 40 : settings.verbosity === 'verbose' ? 240 : 80
  if (lines.length > maxLines) value = lines.slice(-maxLines).join('\n')
  return value
}

function renderLive(skipPhoneUpdate = false, immediate = false): void {
  const activeHud = hud
  if (!activeRuntime || !activeHud || (screen !== 'chat' && screen !== 'terminal' && screen !== 'briefing')) {
    if (!skipPhoneUpdate) updatePhoneUI()
    return
  }
  const generation = renderGeneration
  if (immediate) {
    cancelPendingRender()
    void flushLiveRender(activeHud, skipPhoneUpdate, generation)
    return
  }
  if (renderTimer !== undefined) return
  renderTimer = window.setTimeout(() => {
    renderTimer = undefined
    if (generation !== renderGeneration) return
    void flushLiveRender(activeHud, skipPhoneUpdate, generation)
  }, 60)
}

async function flushLiveRender(activeHud: Hud, skipPhoneUpdate = false, generation = renderGeneration): Promise<void> {
  if (generation !== renderGeneration) return
  if (!skipPhoneUpdate) updatePhoneUI()
  if (renderInFlight) {
    renderDirty = true
    return
  }
  renderInFlight = true
  try {
    if (generation !== renderGeneration) return
    let view: HudView | undefined
    if (screen === 'briefing') {
      const rawText = agentTranscript || agentOutput.text()
      const cleanText = sanitizeOutput(rawText)
      const activity = extractActivity(cleanText)
      view = withAck({
        kind: 'briefing',
        data: { activity, angle: briefingAngle, page: briefingPage },
      })
    } else if (screen === 'chat' || screen === 'terminal') {
      if (audioActive && activeSession?.agent !== 'terminal') {
        const elapsedSeconds = audioStartedAt ? Math.floor((Date.now() - audioStartedAt) / 1000) : 0
        const steps = [
          { label: 'Listen', state: 'done' as const },
          { label: 'Transcribe', state: audioBusy ? 'active' as const : 'pending' as const },
          { label: 'Send', state: 'pending' as const },
          { label: 'Review', state: 'pending' as const },
        ]
        view = withAck({
          kind: 'working',
          data: {
            title: screenTitle(),
            page: { index: 0, count: 1 },
            active: true,
            loading: sessionLoading,
            loadingFrame,
            statusFrame,
            status: audioBusy ? 'TRANSCRIBING VOICE...' : '● LISTENING · TAP TO STOP',
            activitySteps: steps,
            elapsed: formatElapsed(elapsedSeconds),
            stepCount: 2,
            fileCount: agentScreenHistory.length,
            additions: agentScreenHistory.length,
            deletions: 0,
            tokenCount: '',
            footer: { left: '● LISTENING · TAP TO STOP' },
          },
        })
      } else {
        const heading = screenTitle()
        const content = screen === 'chat' ? formatChat() : formatTerminal()
        const bodyText = screen === 'chat' && activeSession?.agent !== 'terminal' ? content : pxTruncate(content, 552)
        view = withAck({
          kind: 'live',
          data: {
            title: screen === 'chat' && activeSession?.agent !== 'terminal' ? 'CAPRI' : `CAPRI  //  ${heading}`,
            page: { index: 0, count: 1 },
            lines: bodyText.split('\n'),
            active: true,
            loading: sessionLoading,
            loadingFrame,
            statusFrame,
            status: liveHistoryStatus(),
            footer: { left: screen === 'chat' && activeSession?.agent !== 'terminal' ? 'LIVE  ·  TAP TO TALK' : status },
          },
        })
      }
    }
    if (!view) return
    await activeHud.show(view)
    if (!activeHud) {
      status = 'Lens display update failed'
      console.error('Capri could not update the live lens view')
      updatePhoneUI(true)
    }
  } finally {
    renderInFlight = false
    if (renderDirty) {
      renderDirty = false
      void flushLiveRender(activeHud, true, renderGeneration)
    }
  }
}

function formatAgentResponse(): string {
  return presentAgentScreen(agentOutput.text() || agentTerminal.text()).response
}

// How many agent responses had started before now. A reply still streaming
// counts, so a send made during it is placed after that reply in the transcript.
function agentReplyCount(): number {
  const current = formatAgentResponse()
  return agentScreenHistory.length + (current && current !== agentScreenHistory.at(-1) ? 1 : 0)
}

function agentChatTranscript(): string {
  const toolLine = latestToolAction ? `TOOL> ${latestToolAction}` : ''
  if (!loadedHistoryLines.length) {
    // No saved history yet (a brand-new session): keep the local ordering.
    const users = chatHistory
      .filter((line) => line.kind === 'in')
      .map((line) => ({ text: line.text, replyCount: line.replyCount }))
    const replies = agentScreenHistory.map((reply) => reply.split('\n').map(readableReplyLine).join('\n'))
    const current = formatAgentResponse()
    if (current && current !== lastShownAgentLine) {
      lastShownAgentLine = current
      replies.push(current.split('\n').map(readableReplyLine).join('\n'))
    }
    return [toolLine, ...turnTranscript(users, replies)].filter(Boolean).join('\n\n')
  }
  // The persisted session is authoritative. Local PTY lines are only a
  // streaming overlay until the harness writes them to the transcript.
  const users = chatHistory
    .filter((line) => line.kind === 'in')
    .map((line) => ({ text: line.text, replyCount: line.replyCount }))
  const replies = agentScreenHistory.map((reply) => reply.split('\n').map(readableReplyLine).join('\n'))
  const current = formatAgentResponse()
  if (current && current !== lastShownAgentLine) {
    lastShownAgentLine = current
    replies.push(current.split('\n').map(readableReplyLine).join('\n'))
  }
  return [toolLine, ...mergeTranscript(loadedHistoryLines, users, replies)].filter(Boolean).join('\n\n')
}

function agentChatLineCount(): number {
  return agentChatTranscript().split('\n').flatMap((line) => wrapLine(line)).length
}

function liveHistoryStatus(): string {
  const offset = screen === 'terminal' ? terminalOffset : chatOffset
  return offset ? `${status}  ·  HISTORY ↑` : status
}

function formatChat(): string {
  if (activeSession && activeSession.agent !== 'terminal') {
    if (audioActive) return '● LISTENING\nSpeak your instruction\nTap once to stop · review before send'
    if (audioBusy && status === 'TRANSCRIBING VOICE...') return 'TRANSCRIBING VOICE\nYour transcript will appear for review'
    const chunks = agentChatTranscript().split('\n').flatMap((line) => wrapLine(line))
    const lines = pageFromEnd(chunks, chatOffset, visibleChatLines())
    return lines.length ? lines.join('\n') : (status === 'LIVE  ·  TAP TO TALK' ? 'No model reply yet.' : status)
  }
  const flattened = chatHistory.flatMap((line) => wrapLine(`${line.kind === 'in' ? 'YOU › ' : line.kind === 'sys' ? '· ' : ''}${line.text}`))
  const lines = pageFromEnd(flattened, chatOffset, visibleChatLines())
  const viewStatus = chatOffset ? `${status}  /  HISTORY ↑` : status
  return [`${viewStatus}`, '', ...lines].join('\n')
}

function phoneTranscriptText(): string {
  const limit = settings.verbosity === 'verbose' ? 240 : 120
  return agentChatTranscript()
    .split('\n')
    .slice(-limit)
    .map((line) => line.length > 4000 ? `${line.slice(0, 3997)}...` : line)
    .join('\n')
}

function readableReplyLine(line: string): string {
  // Spacing is repaired in AgentOutput from the PTY stream. Never invent word
  // boundaries here: splitting camelCase or punctuation mangles real replies.
  return line.replace(/\s+/g, ' ').trim()
}

function formatTerminal(): string {
  const lines = pageFromEnd(terminalText.split('\n'), terminalOffset, visibleTerminalLines())
  const viewStatus = terminalOffset ? `${status}  /  HISTORY ↑` : status
  return [`${viewStatus}`, '', ...lines].join('\n')
}

function visibleChatLines(): number {
  if (settings.hudDensity === 'spacious') return 4
  return MAX_BODY_LINES
}

function visibleTerminalLines(): number {
  if (settings.hudDensity === 'spacious') return 4
  return MAX_BODY_LINES
}

function maxChatHistory(): number {
  if (settings.verbosity === 'concise') return 60
  if (settings.verbosity === 'verbose') return MAX_HISTORY
  return 140
}

function toggleRecording(): void {
  if (audioBusy || (screen !== 'chat' && screen !== 'terminal')) return
  if (audioActive) void stopRecording()
  else void startRecording()
}

async function startRecording(): Promise<void> {
  if (!bridge || !lensReady || audioActive || audioBusy) return
  audioBusy = true
  audioBuffers = []
  status = 'MIC STARTING...'
  await redraw()
  updatePhoneUI(true)
  try {
    const ok = await withBridgeTimeout(bridge.audioControl(true, AudioInputSource.Glasses), 6000, 'Microphone start')
    if (!ok) {
      status = 'MIC UNAVAILABLE  ·  TAP TO RETRY'
      await redraw()
      return
    }
    audioActive = true
    audioStartedAt = Date.now()
    status = '● LISTENING  ·  TAP TO STOP'
    await redraw()
  } catch (error) {
    status = error instanceof Error ? `MIC START FAILED  ·  ${error.message}` : 'MIC START FAILED'
    await redraw()
  } finally {
    audioBusy = false
    updatePhoneUI(true)
  }
}

async function stopRecording(): Promise<void> {
  if (!bridge || !audioActive || audioBusy) return
  audioBusy = true
  status = 'MIC STOPPING...'
  await redraw()
  updatePhoneUI(true)
  try {
    await withBridgeTimeout(bridge.audioControl(false), 6000, 'Microphone stop')
    audioActive = false
    const total = audioBuffers.reduce((sum, chunk) => sum + chunk.byteLength, 0)
    if (total < 3200) {
      status = 'NO SPEECH  ·  TAP TO LISTEN AGAIN'
      await redraw()
      return
    }
    transcribing = true
    transcribeFrame = 0
    startTranscribeAnimation()
    status = 'TRANSCRIBING VOICE...'
    await redraw()
    const pcm = concatBuffers(audioBuffers, total)
    const stats = pcmStats(pcm)
    const seconds = stats.samples / 16000
    if (stats.peak < 80) {
      transcribing = false
      throw new Error(`NO SPEECH  ·  ${seconds.toFixed(1)}S  ·  PEAK ${stats.peak}`)
    }
    // The SDK delivers s16le bytes. The shared builder keeps those bytes paired
    // into 16-bit samples; normalize quiet speech without attenuating healthy
    // audio. Arc.xApi's working phone test uses 22.05 kHz, so match that rate.
    const livePcm = normalizePcm16(pcm)
    const arc = sttSettings.provider === 'arcxapi'
    const wav = pcmBytesToWav(
      arc ? resamplePcm16(livePcm, 16000, 22050) : livePcm,
      arc ? 22050 : 16000,
    )
    if (isSttReady(sttSettings)) {
      promptText = await transcribe(wav, sttSettings)
    } else {
      const sttDevice = devices.find((device) => device.available)
      if (!sttDevice) throw new Error('Set up a speech provider or pair a Capri runtime first')
      const form = new FormData()
      form.append('file', wav, 'capri.wav')
      form.append('model', 'g2-stt')
      const response = await requestJson(sttDevice, '/api/v1/transcribe', {
        method: 'POST',
        body: form,
        timeoutMs: 120000,
      }) as { text?: string }
      promptText = (response.text ?? '').trim()
    }
    if (!promptText) {
      throw new Error(`SPEECH NOT RECOGNIZED  ·  ${seconds.toFixed(1)}S  ·  PEAK ${stats.peak}`)
    }
    terminalInput = screen === 'terminal'
    screen = 'review'
    reviewOffset = 0
    rows = [
      { label: '> Send', action: 'send' },
      { label: '  Cancel', action: 'cancel' },
    ]
    selectedRow = 0
    status = 'TRANSCRIPT READY  ·  SEND OR CANCEL'
    transcribing = false
    await redraw()
  } catch (error) {
    transcribing = false
    sttError = error instanceof Error ? error.message : 'STT request failed'
    sttErrorReturnScreen = terminalInput ? 'terminal' : 'chat'
    screen = 'stt-error'
    status = 'TRANSCRIBE FAILED'
    await redraw()
  } finally {
    audioBusy = false
    updatePhoneUI(true)
  }
}

function handleAudio(event: EvenHubEvent): void {
  if (!audioActive || !event.audioEvent?.audioPcm) return
  audioBuffers.push(event.audioEvent.audioPcm.slice())
}

async function sendInput(text: string, terminal: boolean): Promise<void> {
  if (sendInFlight) {
    status = 'SENDING...'
    await redraw()
    return
  }
  sendInFlight = true
  try {
    const message = text.trim()
    if (!message) throw new Error('Nothing to send')
    const session = activeSession
    const device = activeSessionDevice ?? activeDevice
    if (!device || !session) throw new Error('No active Capri session is attached')
    console.log('[Capri] sendInput', { device: device.name, sessionId: session.id, agent: session.agent, terminal, len: message.length })
    // Text sent while a harness prompt is open gets eaten by its option selector
    // instead of becoming a chat turn, so surface the prompt instead.
    if (!terminal && (pendingApproval || pendingInput)) {
      status = pendingApproval ? 'APPROVAL NEEDED  ·  CHOOSE FIRST' : 'INPUT NEEDED  ·  CHOOSE FIRST'
      screen = 'approval'
      await redraw()
      return
    }
    // The runtime sends the body and Enter as separate PTY writes. Appending our
    // own newline here makes the harness treat the whole thing as a paste.
    let response: { accepted?: boolean; queued?: boolean; state?: string } | undefined
    try {
      response = await postSessionInput(device, session.id, message) as typeof response
    } catch (error) {
      if (!terminal) {
        status = error instanceof Error ? error.message.toUpperCase() : 'INPUT BLOCKED  ·  CHOOSE FIRST'
        await redraw()
      }
      throw error
    }
    console.log('[Capri] sendInput response', response)
    if (!response?.accepted) throw new Error('Input was not accepted')
    if (!terminal && response.state === 'Choose an option first') {
      status = 'INPUT NEEDED  ·  CHOOSE FIRST'
      await redraw()
      return
    }
    const queued = Boolean(response.queued)
    if (terminal) {
      terminalText += `\n$ ${message}\n`
      terminalOffset = 0
      screen = 'terminal'
    } else {
      chatHistory.push({
        kind: 'in',
        text: message,
        timestamp: Date.now(),
        replyCount: agentReplyCount(),
      })
      lastShownAgentLine = ''
      chatOffset = 0
      chatAutoFollowing = true
      screen = 'chat'
    }
    promptText = ''
    reviewOffset = 0
    if (!terminal) {
      // HTTP 200 only proves the PTY accepted the write. Do not claim it reached
      // the saved session until the transcript contains the message.
      pendingConfirmationText = message
      pendingSentAt = Date.now()
      pendingState = queued ? 'QUEUED' : 'ACCEPTED'
      status = `${pendingState}  ·  ${session.title.slice(0, 20)}`
      scheduleHistoryConfirmation()
    }
    await redraw()
  } finally {
    sendInFlight = false
  }
}

async function postSessionInput(device: Device, sessionID: string, text: string, choice = false): Promise<unknown> {
  const url = `${device.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionID)}/input`
  console.log('[Capri] postSessionInput', { url, hasToken: Boolean(device.token), choice })
  return requestJson(device, `/api/v1/sessions/${encodeURIComponent(sessionID)}/input`, {
    method: 'POST',
    body: choice ? { text, choice: true } : { text },
  })
}

/** Answer a harness selector. This is not a chat turn: the runtime must send
 * the selected option into the open picker instead of treating it as a message
 * that should be queued for the next turn. */
async function sendInteractiveChoice(choice: string): Promise<void> {
  const session = activeSession
  const device = activeSessionDevice ?? activeDevice
  if (!device || !session) throw new Error('No active Capri session is attached')
  const response = await postSessionInput(device, session.id, choice, true) as { accepted?: boolean } | undefined
  if (!response?.accepted) throw new Error('Selection was not accepted')
}

async function answerInteractiveChoice(choice: string): Promise<void> {
  if (!activeSession || !pendingInput) return
  const answeredPrompt = pendingInput.prompt
  try {
    await sendInteractiveChoice(choice)
    pendingInput = undefined
    lastInputPrompt = answeredPrompt
    screen = approvalReturnScreen === 'approval' ? 'chat' : approvalReturnScreen
    status = 'LIVE  ·  TAP TO TALK'
  } catch (error) {
    status = error instanceof Error ? error.message.toUpperCase() : 'Could not send selection'
  }
  updatePhoneUI(true)
  await redraw()
}

function cancelReview(): void {
  const returnScreen: Screen = terminalInput ? 'terminal' : 'chat'
  screen = returnScreen
  reviewOffset = 0
  promptText = ''
  status = 'LIVE  ·  TAP TO TALK'
  updatePhoneUI(true)
  void redraw()
}

async function activateRow(row: Row): Promise<void> {
  if (row.action === 'page-next') {
    listPage += 1
    selectedRow = 0
    await redraw()
    return
  }
  if (row.action === 'page-prev') {
    listPage = Math.max(0, listPage - 1)
    selectedRow = 0
    await redraw()
    return
  }
  if (row.action === 'retry-agents') return showAgents()
  if (row.action === 'retry-sessions') return openSessions()
  if (row.action === 'more-back') {
    screen = moreReturnScreen
    await redraw()
    return
  }
  if (row.action === 'history-older') {
    if (screen !== 'more') return
    if (moreReturnScreen === 'chat' && activeSession?.agent !== 'terminal') {
      chatOffset = Math.min(maxScrollOffset(agentChatLineCount(), visibleChatLines()), chatOffset + visibleChatLines())
      chatAutoFollowing = false
    }
    else if (moreReturnScreen === 'chat') chatOffset = Math.min(maxScrollOffset(chatHistory.length, visibleChatLines()), chatOffset + visibleChatLines())
    else if (moreReturnScreen === 'terminal') terminalOffset = Math.min(maxScrollOffset(terminalText.split('\n').length, visibleTerminalLines()), terminalOffset + visibleTerminalLines())
    screen = moreReturnScreen
    await redraw()
    return
  }
  if (row.action === 'latest-output') {
    chatOffset = 0
    chatAutoFollowing = true
    terminalOffset = 0
    screen = moreReturnScreen
    await redraw()
    return
  }
  if (row.action === 'approvals') {
    if (pendingApproval) showApproval(pendingApproval)
    else {
      screen = moreReturnScreen
      status = 'No pending approvals'
      await redraw()
    }
    return
  }
  if (!['page-next', 'page-prev'].includes(row.action)) listPage = 0
  if (row.action === 'device') return selectDevice(row.value ?? '')
  if (row.action === 'new_session') {
    return showAgents()
  }
  if (row.action === 'resume_session') {
    return openSessions()
  }
  if (row.action === 'agent') {
    const agent = agents.find((item) => item.id === row.value)
    if (agent) await openModels(agent, modelMode)
    return
  }
  if (row.action === 'model') {
    activeModel = row.value ?? ''
    if (modelMode === 'new' && activeAgent) {
      await startSession(activeAgent.id, activeModel)
    } else if (modelMode === 'change' && activeSession && activeDevice) {
      try {
        await requestJson(activeDevice, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/model`, {
          method: 'POST',
          body: { model: activeModel },
        })
        status = `MODEL SET  /  ${activeModel || 'DEFAULT'}`
      } catch (error) {
        status = error instanceof Error ? error.message : 'Could not change model'
      }
      screen = modelReturnScreen
      await redraw()
    } else {
      screen = modelReturnScreen
      status = `AVAILABLE MODEL  /  ${activeModel || 'DEFAULT'}`
      await redraw()
    }
    return
  }
  if (row.action === 'session') {
    const session = sessions.find((item) => item.id === row.value)
    if (session) {
      try {
        await showRuntimes(session)
      } catch (error) {
        activeSession = undefined
        pendingResumeSession = undefined
        activeSavedSessionId = ''
        activeSessionDevice = undefined
        screen = 'resume'
        status = error instanceof Error ? error.message : 'Could not open session'
        await redraw()
      }
    }
    return
  }
  if (row.action === 'runtime') {
    const resume = pendingResumeSession
    if (resume) await startSession(resume.agent, '', resume.id, row.value ?? resume.agent)
    return
  }
  if (row.action === 'send') {
    try {
      await sendInput(promptText, terminalInput)
    } catch (error) {
      status = error instanceof Error ? error.message : 'Could not send input'
      await redraw()
    }
    return
  }
  if (row.action === 'approval') {
    if (!activeDevice || !activeSession || !pendingApproval) return
    try {
      const response = await requestJson(activeDevice, `/api/v1/sessions/${encodeURIComponent(activeSession.id)}/approval`, {
        method: 'POST',
        body: { choice: row.value ?? 'deny' },
      }) as { accepted?: boolean }
      if (!response.accepted) throw new Error('Approval denied')
      pendingApproval = undefined
      clearSavedApproval()
      screen = approvalReturnScreen
      status = `APPROVAL SENT  /  ${row.label.toUpperCase()}`
      await redraw()
    } catch (error) {
      status = error instanceof Error ? error.message : 'Could not send approval'
      await redraw()
    }
    return
  }
  if (row.action === 'input-option') {
    await answerInteractiveChoice(row.value ?? row.label)
    return
  }
  if (row.action === 'cancel') {
    cancelReview()
    return
  }
}

function goBack(): void {
  if (audioActive) {
    void stopRecording()
    return
  }
  if (audioBusy) return
  if (screen === 'devices') {
    void runtime?.exitApp().catch(() => {})
    return
  }
  if (screen === 'session-choice') {
    void refreshDevices()
  } else if (screen === 'new_agent' || screen === 'new_session' || screen === 'resume') {
    void selectDevice(activeDevice?.name ?? '')
  } else if (screen === 'runtimes') {
    pendingResumeSession = undefined
    void openSessions()
  } else if (screen === 'more') {
    screen = moreReturnScreen
    void redraw()
  } else if (screen === 'error') {
    screen = errorReturnScreen
    errorMessage = ''
    if (screen === 'chat' || screen === 'terminal') startAgentScreenHistory()
    void redraw()
  } else if (screen === 'stt-error') {
    screen = sttErrorReturnScreen
    sttError = ''
    status = 'LIVE  ·  TAP TO TALK'
    void redraw()
  } else if (screen === 'briefing') {
    screen = approvalReturnScreen
    void redraw()
  } else if (screen === 'review') {
    screen = terminalInput ? 'terminal' : 'chat'
    reviewOffset = 0
    promptText = ''
    status = 'LIVE  ·  TAP TO TALK'
    void redraw()
  } else if (screen === 'approval') {
    pendingInput = undefined
    lastInputPrompt = ''
    screen = approvalReturnScreen
    void redraw()
  } else if (screen === 'chat' || screen === 'terminal') {
    streamAbort?.abort()
    stopAgentScreenHistory()
    sendInFlight = false
    const session = activeSession
    const device = activeSessionDevice
    if (session && device) {
      void requestJson(device, `/api/v1/sessions/${encodeURIComponent(session.id)}`, { method: 'DELETE' }).catch((error) => {
        console.warn('Capri could not close the session while going back', error)
      })
    }
    activeSession = undefined
    activeSavedSessionId = ''
    activeSessionDevice = undefined
    activeTargetDevice = undefined
    pendingApproval = undefined
    void selectDevice(activeDevice?.name ?? '')
  }
}

async function redraw(updatePhone = true): Promise<void> {
  if (updatePhone) updatePhoneUI()
  cancelPendingRender()
  const activeHud = hud
  if (!activeHud) return

  const view = viewForScreen()
  if (!view) return
  await activeHud.show(withAck(view))
}

function viewForScreen(): HudView | undefined {
  const title = screenTitle()

  if (screen === 'error') {
    return {
      kind: 'box',
      icon: 'warning',
      title: 'CAPRI ERROR',
      count: '',
      body: errorMessage || 'Unknown Capri error',
      hint: 'DOUBLE TAP TO RETURN',
    }
  }

  if (screen === 'stt-error') {
    return {
      kind: 'box',
      icon: 'warning',
      title: 'TRANSCRIBE ERROR',
      count: '',
      body: `Something went wrong:\n${sttError}\n\nTap RETRY or 2× CANCEL`,
      hint: 'TAP RETRY  ·  2× CANCEL',
    }
  }

  if (screen === 'devices') {
    return {
      kind: 'devices',
      data: {
        title: 'Cyberdecks',
        page: { index: 0, count: 1 },
        rows: devices.map((device) => ({
          name: device.name,
          ip: device.ip,
          online: device.online,
          available: device.available,
          ssh: device.sshHost,
        })),
        selected: selectedRow,
        footer: { left: status },
      },
    }
  }
  if (screen === 'approval' && pendingApproval) {
    return {
      kind: 'approval',
      data: {
        title,
        page: { index: 0, count: 1 },
        prompt: pendingApproval.prompt,
        options: pendingApproval.options,
        selected: selectedRow,
        footer: { left: status },
      },
    }
  }
  if (screen === 'approval' && pendingInput) {
    return {
      kind: 'approval',
      data: {
        title: 'INPUT NEEDED',
        page: { index: 0, count: 1 },
        prompt: pendingInput.prompt,
        options: pendingInput.options,
        selected: selectedRow,
        footer: { left: status },
      },
    }
  }
  if (screen === 'review') {
    const options = visibleRows().map((row) => ({ label: row.label }))
    return {
      kind: 'live',
      data: {
        title,
        page: { index: 0, count: 1 },
        lines: reviewBody(promptText, options, selectedRow, reviewOffset),
        active: true,
        status,
        footer: { left: 'SWIPE SCROLL  ·  TAP SEND  ·  2× CANCEL' },
      },
    }
  }
  if (screen === 'briefing') {
    const rawText = agentTranscript || agentOutput.text()
    const cleanText = sanitizeOutput(rawText)
    const activity = extractActivity(cleanText)
    return {
      kind: 'briefing',
      data: { activity, angle: briefingAngle, page: briefingPage },
    }
  }
  if (screen === 'new_agent' || screen === 'resume' || screen === 'runtimes' || screen === 'more') {
    const listRows = visibleRows().map((row) => {
      if (row.action !== 'session') return { label: row.label }
      const session = sessions.find((item) => item.id === row.value)
      return {
        label: row.label,
        value: row.detail || session?.cwd || activeDevice?.name || '',
        meta: session ? sessionHarness(session) : '',
        activity: row.activity || relativeActivity(session?.updatedAt),
        approval: row.approval,
      }
    })
    return {
      kind: 'list',
      data: {
        title,
        page: {
          index: screen === 'resume' ? Math.floor(Math.max(0, selectedRow) / 2) : listPage,
          count: listPageCount(),
        },
        rows: listRows,
        selected: selectedRow,
        footer: { left: status },
      },
    }
  }
  if (screen === 'chat' || screen === 'terminal') {
    // Image 2: Working screen while audio is active — activity list on left,
    // graph image tile on right, elapsed/stats at bottom left.
    if (audioActive && activeSession?.agent !== 'terminal') {
      const steps = [
        { label: 'Listen', state: 'allowed' as const },
        { label: 'Transcribe', state: 'active' as const },
        { label: 'Send', state: 'pending' as const },
        { label: 'Review', state: 'pending' as const },
      ]
      const elapsedSeconds = audioStartedAt ? Math.floor((Date.now() - audioStartedAt) / 1000) : 0
      const activeStep = steps.findIndex(s => s.state === 'active')
      const stepsWithState = steps.map((s, i) => ({
        ...s,
        state: i < activeStep ? 'done' as const : i === activeStep ? 'active' as const : 'pending' as const,
      }))
      return {
        kind: 'working',
        data: {
          title,
          page: { index: 0, count: 1 },
          active: true,
          loading: sessionLoading,
          loadingFrame,
          statusFrame,
          status: audioBusy ? 'TRANSCRIBING VOICE...' : '● LISTENING · TAP TO STOP',
          activitySteps: stepsWithState,
          elapsed: formatElapsed(elapsedSeconds),
          stepCount: activeStep + 1,
          fileCount: agentScreenHistory.length,
          additions: agentScreenHistory.length,
          deletions: 0,
          tokenCount: '',
          footer: { left: '● LISTENING · TAP TO STOP' },
        },
      }
    }
    return {
      kind: 'live',
      data: {
        title: `CAPRI  //  ${title}`,
        page: { index: 0, count: 1 },
        lines: (screen === 'chat' ? formatChat() : formatTerminal()).split('\n'),
        active: true,
        loading: sessionLoading,
        loadingFrame,
        statusFrame,
        status: liveHistoryStatus(),
        footer: { left: screen === 'chat' && activeSession?.agent !== 'terminal' ? 'LIVE  ·  TAP TO TALK' : status },
      },
    }
  }
  return undefined
}

function sessionHarness(session: SessionInfo): string {
  const runtime = session.runtime || session.agent
  if (runtime === 'nclaude') return 'NCLAUDE'
  if (runtime === 'claude') return 'CLAUDE'
  return runtime.toUpperCase()
}

function sortSessions(items: SessionInfo[]): SessionInfo[] {
  return sortSessionsByLastUsed(items)
}

function relativeActivity(value?: number): string {
  if (!value) return '—'
  const timestamp = value < 1_000_000_000_000 ? value * 1000 : value
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  return `${Math.floor(days / 7)}w`
}

function screenTitle(): string {
  const context = activeTargetDevice ? `  /  ${activeTargetDevice.name}` : activeDevice ? `  /  ${activeDevice.name}` : ''
  if (screen === 'devices') return 'Cyberdecks'
  if (screen === 'session-choice') return `SESSION PROTOCOL${context}`
  if (screen === 'new_agent') return `NEW SESSION${context}`
  if (screen === 'new_session') return `MODELS / ${activeAgent?.name ?? 'AGENT'}`
  if (screen === 'resume') return `SESSIONS${context}`
  if (screen === 'runtimes') return 'CHOOSE RUNTIME'
  if (screen === 'more') return `RUNNER TOOLS${context}`
  if (screen === 'error') return 'CAPRI ERROR'
  if (screen === 'review') return terminalInput ? 'REVIEW / COMMAND' : 'REVIEW / PROMPT'
  if (screen === 'approval') return `APPROVAL NEEDED${context}`
  if (screen === 'terminal') return `TERMINAL${context}`
  if (screen === 'chat' && activeSession?.agent !== 'terminal') {
    return 'LIVE'
  }
  return `${activeAgent?.name ?? 'SESSION'}${context}`
}

function listPageCount(): number {
  const pageSize = screen === 'resume' ? 2 : LIST_PAGE_SIZE
  return Math.max(1, Math.ceil(rows.length / pageSize))
}

function visibleRows(): Row[] {
  return rows
}


async function request(device: Device, path: string, init: ApiInit = {}): Promise<Response> {
  const token = device.token || API_TOKEN
  if (!token) throw new Error('Capri runtime token is missing; open Setup to pair this machine')
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  const isForm = init.body instanceof FormData
  const isObject = init.body !== undefined && init.body !== null && typeof init.body === 'object' && !isForm && !(init.body instanceof Blob) && !(init.body instanceof ArrayBuffer) && !ArrayBuffer.isView(init.body)
  if (isObject) headers.set('Content-Type', 'application/json')
  const body: BodyInit | undefined = isObject ? JSON.stringify(init.body) : init.body as BodyInit | undefined
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), init.timeoutMs ?? 12000)
  try {
    const { timeoutMs: _timeoutMs, body: _body, ...fetchInit } = init
    const url = device.baseUrl + path
    console.log('[Capri] fetch', init.method ?? 'GET', url)
    return await fetch(url, { ...fetchInit, headers, body, signal: init.signal ?? controller.signal, cache: 'no-store' })
  } finally {
    window.clearTimeout(timeout)
  }
}

async function requestJson(device: Device, path: string, init: ApiInit = {}): Promise<unknown> {
  const response = await request(device, path, init)
  const body = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new Error(body.error ?? `Service returned ${response.status}`)
  return body
}

function sanitizeOutput(value: string): string {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[()][0-2A-Z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\r/g, '\n')
}

function concatBuffers(parts: Uint8Array[], length: number): Uint8Array {
  const merged = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return merged
}

function agentLabel(id: string): string {
  if (id === 'claude') return 'Claude'
  if (id === 'nclaude') return 'nClaude'
  if (id === 'codex') return 'Codex'
  if (id === 'opencode') return 'OpenCode'
  if (id === 'ghost') return 'Ghost'
  if (id === 'codewhale') return 'CodeWhale'
  if (id === 'dsh') return 'DSH'
  if (id === 'kimi') return 'Kimi Code'
  if (id === 'gemini') return 'Gemini CLI'
  if (id === 'cline') return 'Cline'
  return id.toUpperCase()
}

function cleanup(): void {
  if (renderTimer !== undefined) window.clearTimeout(renderTimer)
  renderTimer = undefined
  if (audioActive) void bridge?.audioControl(false, AudioInputSource.Glasses)
  audioActive = false
  streamAbort?.abort()
  unsubscribeHub?.()
  stopAgentScreenHistory()
  if (statusTimer !== undefined) window.clearInterval(statusTimer)
  statusTimer = undefined
}
