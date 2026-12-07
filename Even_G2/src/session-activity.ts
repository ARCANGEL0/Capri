// Extract session activity (files edited, commits, tools used) from agent
// transcript text for the briefing constellation + breakdown view.
//
// The agent-presentation module already filters tool calls for display; this
// module counts them for the constellation. It reads the raw PTY transcript
// (not the filtered presentAgentScreen output) so edit/commit lines survive.

export interface ActivityFile {
  path: string
  edits: number
}

export interface ActivityCommit {
  hash: string
  message: string
  time: number
}

export interface ActivityTool {
  name: string
  count: number
}

export interface SessionActivity {
  files: ActivityFile[]
  commits: ActivityCommit[]
  tools: ActivityTool[]
  totalEdits: number
  totalCommits: number
}

const EDIT_LINE = /^(?:Edited|Created|Updated|Wrote|Applied|Removed)\s+(.+?)(?:\s+\(|$)/i
const COMMIT_LINE = /^(?:\[[\w-]+\s+)?([0-9a-f]{7,40})[\]\)]?\s+(.+)$/i
const TOOL_NAMES = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'Task', 'WebFetch', 'WebSearch', 'Search', 'Shell', 'ApplyPatch', 'NotebookEdit', 'TodoWrite', 'Browser', 'Computer', 'MCP']

export function extractActivity(transcript: string): SessionActivity {
  const files = new Map<string, number>()
  const tools = new Map<string, number>()
  const commits: ActivityCommit[] = []
  const now = Date.now()

  for (const raw of transcript.split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim()
    if (!line) continue

    // Tool call lines (e.g. "Edit(/path/to/file.ts)", "Bash(npm test)")
    for (const name of TOOL_NAMES) {
      const pattern = new RegExp(`(?:[●⏺•*·>]\\s*)?${name}(?:\\s*\\((.*)\\)|\\s*[:—-]\\s*(.*))`, 'i')
      const match = line.match(pattern)
      if (match) {
        tools.set(name, (tools.get(name) ?? 0) + 1)
        const target = (match[1] ?? match[2] ?? '').replace(/[()]/g, '').trim()
        if (target && (name === 'Edit' || name === 'Write' || name === 'ApplyPatch' || name === 'NotebookEdit')) {
          // Claude writes calls as Edit(/path) or Write(file_path="/path"); strip
          // the Write parameter name so only the path is recorded.
          const pathText = target.replace(/^file_path\s*=\s*['"]?/i, '').replace(/['"]$/i, '')
          const path = pathText.split(/\s+/)[0].replace(/^['"`]|['"`]$/g, '')
          if (path) files.set(path, (files.get(path) ?? 0) + 1)
        }
        break
      }
    }

    // Edited/Created/Updated lines from tool output
    const edit = line.match(EDIT_LINE)
    if (edit) {
      const path = edit[1].replace(/^['"`]|['"`]$/g, '').split(/\s+/)[0]
      if (path) files.set(path, (files.get(path) ?? 0) + 1)
      continue
    }

    // Git commit lines
    if (/^(?:\[[\w-]+\s+)?[0-9a-f]{7,40}[\]]?\s+/i.test(line) && !/^(?:\d+\s+[+-]|\d{4}-)/.test(line)) {
      const commit = line.match(COMMIT_LINE)
      if (commit) {
        commits.push({ hash: commit[1].slice(0, 8), message: commit[2].slice(0, 80), time: now - commits.length * 60_000 })
      }
    }
  }

  const allFiles = [...files.entries()].map(([path, edits]) => ({ path, edits }))
  const fileList = allFiles.slice().sort((a, b) => b.edits - a.edits).slice(0, 12)

  const toolList = [...tools.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)

  return {
    files: fileList,
    commits: commits.slice(-8).reverse(),
    tools: toolList,
    totalEdits: allFiles.reduce((sum, f) => sum + f.edits, 0),
    totalCommits: commits.length,
  }
}

/** Shorten a path to fit the briefing right column (~28 chars). */
export function shortPath(path: string, max = 28): string {
  if (path.length <= max) return path
  const parts = path.split('/')
  const tail = parts.at(-1) ?? path
  if (tail.length <= max - 1) return `…${tail}`
  return tail.slice(0, max - 1) + '…'
}
