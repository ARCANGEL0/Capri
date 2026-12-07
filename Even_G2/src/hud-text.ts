// Text payloads for the live HUD. Keeping this pure means gesture feedback can
// be tested without booting a canvas or the Even bridge.

export interface LiveTextData {
  title: string
  lines: string[]
  active: boolean
  loading?: boolean
  loadingFrame?: number
  statusFrame?: number
  status?: string
  footer: { left: string; right?: string }
}

export type LiveTextSlots = { count: string; body: string; hint: string }

export interface ApprovalTextData {
  title: string
  prompt: string
  options: Array<{ label: string }>
  selected: number
  status?: string
}

const fit = (value: string, max: number): string => (
  value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`
)

function wrapPrompt(text: string, width: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  const lines: string[] = []
  let current = ''
  let consumed = 0
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word
    if (candidate.length <= width) {
      current = candidate
      consumed += 1
      continue
    }
    if (current) lines.push(current)
    current = word
    consumed += 1
    if (lines.length === maxLines - 1) break
  }
  if (lines.length < maxLines && current) lines.push(current)
  if (consumed < words.length && lines.length) {
    lines[lines.length - 1] = fit(`${lines.at(-1)} …`, width)
  }
  return lines.slice(0, maxLines).map((line) => fit(line || '—', width))
}

/** Approval/input screens use the same text-only layout as chat, so a swipe
 * rewrites one container instead of uploading four image tiles over BLE. */
export function approvalTexts(data: ApprovalTextData, ack = false): LiveTextSlots {
  const prompt = wrapPrompt(data.prompt || 'INPUT REQUIRED', 52, 2)
  const optionWidth = 48
  const visible = Math.max(1, Math.min(4, 6 - prompt.length))
  const start = Math.max(0, Math.min(data.selected - visible + 1, data.options.length - visible))
  const options = data.options.slice(start, start + visible)
  const lines = [...prompt, '']
  options.forEach((option, index) => {
    const selected = start + index === data.selected
    lines.push(`${selected ? '▶' : '·'} ${fit(option.label || '—', optionWidth)}`)
  })
  const status = fit((data.status || '').replace(/\s+/g, ' ').trim(), 34)
  const label = status.startsWith(data.title) ? status : `${data.title}  ·  ${status}`
  return {
    count: `${clockHHMM()}  ·  ${label}`,
    body: lines.join('\n'),
    hint: `${ack ? '› ' : ''}SWIPE SCROLL  ·  TAP SELECT  ·  2× RETURN`,
  }
}

export function clockHHMM(): string {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

export function liveTexts(data: LiveTextData, ack = false): LiveTextSlots {
  const status = (data.status || '').replace(/\s+/g, ' ').trim()
  const loop = status.length > 34 ? `${status}   ·   ` : status
  const offset = loop.length > 34 ? (data.statusFrame ?? 0) % loop.length : 0
  const shownStatus = loop.length > 34 ? (loop + loop).slice(offset, offset + 34) : status
  const frames = ['·  ·  ·', '○  ·  ·', '·  ○  ·', '·  ·  ○']
  const body = data.loading
    ? `${frames[(data.loadingFrame ?? 0) % frames.length]}\nLOADING SESSION`
    : data.lines.join('\n')
  return {
    count: `${clockHHMM()}  ·  ${shownStatus}`,
    body,
    // Instant acknowledgement marker: a text write, not an image tile upload.
    hint: `${ack ? '› ' : ''}${data.footer.left}`,
  }
}

export function briefingTexts(activity: import('./session-activity').SessionActivity, page = 'activity'): LiveTextSlots {
  const lines: string[] = []
  if (page === 'files') {
    lines.push(`${activity.totalEdits} edits`)
    for (const file of activity.files.slice(0, 5)) {
      lines.push(`${file.path.split('/').at(-1) ?? file.path} ×${file.edits}`)
    }
  } else if (page === 'commits') {
    lines.push(`${activity.totalCommits} commits`)
    for (const commit of activity.commits.slice(0, 5)) {
      lines.push(`${commit.hash} ${commit.message.slice(0, 20)}`)
    }
  } else {
    lines.push(`${activity.totalEdits} edits · ${activity.totalCommits} commits`)
    for (const file of activity.files.slice(0, 3)) {
      lines.push(`${file.path.split('/').at(-1) ?? file.path} ×${file.edits}`)
    }
    if (activity.tools.length) {
      for (const tool of activity.tools.slice(0, 2)) {
        lines.push(`${tool.name} ×${tool.count}`)
      }
    }
  }
  const hint = page === 'activity' ? 'TAP FILES  ·  SWIPE  ·  2× RETURN'
    : page === 'files' ? 'TAP COMMITS  ·  SWIPE  ·  2× RETURN'
    : 'TAP ACTIVITY  ·  SWIPE  ·  2× RETURN'
  return {
    count: `${clockHHMM()}  ·  BRIEFING`,
    body: lines.join('\n').slice(0, 2000) || 'No activity yet',
    hint,
  }
}
