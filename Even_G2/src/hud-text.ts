// Text payloads for the live HUD. Keeping this pure means gesture feedback can
// be tested without booting a canvas or the Even bridge.

export interface LiveTextData {
  title: string
  lines?: string[]
  active?: boolean
  loading?: boolean
  loadingFrame?: number
  statusFrame?: number
  status?: string
  footer: { left: string; right?: string }
  // Reference Image 2: activity steps with status markers
  activitySteps?: Array<{ label: string; state: 'pending' | 'active' | 'done' | 'allowed' }>
  elapsed?: string
  stepCount?: number
  fileCount?: number
  additions?: number
  deletions?: number
  tokenCount?: string
  // Reference Image 1: completion stats
  done?: boolean
  doneSummary?: string
}

export type LiveTextSlots = { count: string; body: string; hint: string }

export interface ApprovalTextData {
  title: string
  prompt: string
  options: Array<{ label: string }>
  selected: number
  status?: string
  // Reference Image 3: diff view fields
  diff?: {
    kind: 'EDIT' | 'WRITE' | 'BASH'
    file?: string
    lines: Array<{ type: 'add' | 'del' | 'ctx'; text: string }>
    needsNetwork?: boolean
  }
  elapsed?: string
}

const fit = (value: string, max: number): string => (
  value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`
)
void fit

function drawDiff(data: ApprovalTextData): string[] {
  const d = data.diff
  if (!d) return []
  const width = 50
  const headerLeft = d.kind
  const headerRight = d.needsNetwork ? 'NEEDS NETWORK' : ''
  const header = `┌─ ${headerLeft}${' '.repeat(Math.max(0, width - d.kind.length - headerRight.length - 4))}─ ${headerRight} ┐`
  const lines = [header]
  for (const line of d.lines) {
    const sign = line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '
    lines.push(`│ ${sign}${line.text}${' '.repeat(Math.max(0, width - 4 - sign.length - line.text.length))} │`)
  }
  lines.push(`└${'─'.repeat(width + 2)}┘`)
  return lines
}

/** Approval/input screens match reference Image 3: a diff box with line
 * deltas, kind header, NEEDS NETWORK flag, bottom-right timer, and a footer
 * of “Tap allow · Double tap deny”. */
export function approvalTexts(data: ApprovalTextData, ack = false): LiveTextSlots {
  // Reference Image 3: diff view when diff data is present
  if (data.diff) {
    const count = `▶ Allow? · ${data.options.length}`
    const bodyLines = drawDiff(data)
    const body = bodyLines.length ? bodyLines.join('\n') : data.prompt || 'INPUT REQUIRED'
    const hint = data.elapsed
      ? `${data.elapsed}\nTap allow · Double tap deny`
      : 'Tap allow · Double tap deny'
    return { count, body, hint }
  }
  // Fallback: original swipe-based option selector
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

export function clockHHMM(): string {
  const now = new Date()
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

function marker(state: 'pending' | 'active' | 'done' | 'allowed'): string {
  switch (state) {
    case 'pending': return '□'
    case 'active': return '●'
    case 'done': return '✔'
    case 'allowed': return '●'
    default: return '□'
  }
}

export function formatElapsed(seconds?: number): string {
  if (seconds == null) return ''
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function liveTexts(data: LiveTextData, ack = false): LiveTextSlots {
  // Reference Image 1: Done screen
  if (data.done) {
    const parts: string[] = []
    if (data.fileCount != null) parts.push(`${data.fileCount} file${data.fileCount !== 1 ? 's' : ''}`)
    if (data.additions != null || data.deletions != null) parts.push(`${data.additions ?? 0}+${data.deletions ?? 0}-`)
    if (data.elapsed != null) parts.push(data.elapsed)
    if (data.tokenCount) parts.push(data.tokenCount)
    const stats = parts.join(' · ')
    return {
      count: `▶ Done${stats ? ` · ${stats}` : ''}`,
      body: data.title,
      hint: '',
    }
  }

  // Reference Image 2: Working screen
  const steps = data.activitySteps ?? []
  const body = steps.length
    ? steps.map(step => `${marker(step.state)} ${step.label}`).join('\n')
    : (data.lines ?? []).join('\n')

  const stats = [
    data.elapsed != null ? `ELAPSED ${data.elapsed}` : '',
    data.stepCount != null ? `${data.stepCount} STEPS` : '',
    data.fileCount != null ? `${data.fileCount} FILES` : '',
    data.additions != null || data.deletions != null ? `+${data.additions ?? 0} -${data.deletions ?? 0}` : '',
  ].filter(Boolean).join('   ·   ')

  return {
    count: `▶ ${data.active ? 'Working' : (data.status || 'Working')}`,
    body,
    hint: `${ack ? '› ' : ''}${stats || data.footer.left}`,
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
