// Constellation renderer for the session briefing.
//
// Draws a monochrome network of nodes (files/tools) and edges (activity)
// onto a canvas, then encodes it as a PNG tile for an image container.
// Nodes are files edited and tools used; edges connect files to the tools
// that touched them. Central node is the session itself.
//
// Enhanced: differentiates changed vs unchanged files, shows commit messages,
// and adds depth-based visibility for the patch visualization.

import { Pixels, BRIGHT, MID, DIM } from './canvas'
import type { SessionActivity } from '../../session-activity'

export interface ConstellationNode {
  id: string
  label: string
  kind: 'session' | 'file' | 'tool' | 'commit' | 'changed'
  x: number
  y: number
  z: number
  x3d?: number
  y3d?: number
  z3d?: number
  edits?: number
  committed?: boolean
}

export interface ConstellationEdge {
  from: string
  to: string
}

/** Determine if a file was actually edited in this patch/session. */
function hasEdits(file: { path: string; edits: number }): boolean {
  return file.edits > 0
}

/** Build node positions for the constellation. angle is the swipe rotation in radians. */
export function layoutNodes(activity: SessionActivity, w: number, h: number, angle = 0): { nodes: ConstellationNode[]; edges: ConstellationEdge[] } {
  const nodes: ConstellationNode[] = []
  const edges: ConstellationEdge[] = []
  const cx = w / 2
  const cy = h / 2
  const focalLength = w

  function project(x3d: number, y3d: number, z3d: number): { x: number; y: number } {
    const factor = focalLength / (focalLength + z3d)
    return { x: Math.max(0, Math.min(w, cx + x3d * factor)), y: Math.max(0, Math.min(h, cy + y3d * factor)) }
  }

  // Central session node
  const session3d = { x: 0, y: 0, z: 0 }
  const session2d = project(session3d.x, session3d.y, session3d.z)
  nodes.push({ id: 'session', label: 'SESSION', kind: 'session', x: session2d.x, y: session2d.y, z: session3d.z, edits: activity.totalEdits, committed: activity.totalCommits > 0 })

  const files = activity.files.slice(0, 6)
  const tools = activity.tools.slice(0, 4)
  const total = files.length + tools.length
  if (!total) return { nodes, edges }

  // Place files on a ring around the session, rotated by angle.
  const radius = Math.min(w, h) * 0.38
  files.forEach((file, i) => {
    const isChanged = hasEdits(file)
    const angle3d = (i / files.length) * Math.PI * 2 - Math.PI / 2 + angle
    const x3d = Math.cos(angle3d) * radius
    const y3d = Math.sin(angle3d) * radius
    const z3d = Math.sin(angle3d) * 40
    const projected = project(x3d, y3d, z3d)
    const nodeKind = isChanged ? 'file' : 'changed'
    nodes.push({
      id: `file-${i}`,
      label: file.path.split('/').at(-1) ?? file.path,
      kind: nodeKind,
      x: projected.x,
      y: projected.y,
      z: z3d,
      x3d,
      y3d,
      edits: file.edits,
      committed: isChanged,
    })
    edges.push({ from: 'session', to: `file-${i}` })
  })

  // Place tools on an inner ring
  const innerRadius = radius * 0.5
  tools.forEach((tool, i) => {
    const angle3d = (i / tools.length) * Math.PI * 2 + Math.PI / 4 + angle
    const x3d = Math.cos(angle3d) * innerRadius
    const y3d = Math.sin(angle3d) * innerRadius
    const z3d = Math.sin(angle3d) * 40
    const projected = project(x3d, y3d, z3d)
    nodes.push({ id: `tool-${i}`, label: tool.name, kind: 'tool', x: projected.x, y: projected.y, z: z3d })
    // Connect tools to files they likely touched
    if (files.length) {
      const targetIdx = i % files.length
      edges.push({ from: `tool-${i}`, to: `file-${targetIdx}` })
    }
  })

  // Commit nodes as small satellites around files
  activity.commits.slice(0, 4).forEach((commit, i) => {
    const fileIdx = i % Math.max(1, files.length)
    const file = nodes.find(n => n.id === `file-${fileIdx}`)
    if (!file) return
    const x3d = file.x3d! + (i % 2 === 0 ? 20 : -20)
    const y3d = file.y3d! + (i % 2 === 0 ? -16 : 16)
    const z3d = file.z !== undefined ? file.z : 0
    const projected = project(x3d, y3d, z3d)
    // Show abbreviated hash
    const displayLabel = commit.hash.length <= 8 ? commit.hash : commit.hash.slice(0, 8)
    nodes.push({
      id: `commit-${i}`,
      label: displayLabel,
      kind: 'commit',
      x: projected.x,
      y: projected.y,
      z: z3d,
      x3d,
      y3d,
    })
    edges.push({ from: `file-${fileIdx}`, to: `commit-${i}` })
  })

  // Add "changed" summary node if there are changes
  if (activity.totalEdits > 0 || activity.totalCommits > 0) {
    nodes.push({
      id: 'summary',
      label: `${activity.totalEdits} edits · ${activity.totalCommits} commits`,
      kind: 'changed',
      x: cx,
      y: cy,
      z: -20,
    })
  }

  return { nodes, edges }
}

/** Render the constellation to a monochrome canvas. */
export function drawConstellation(activity: SessionActivity, width = 288, height = 144, angle = 0): Pixels {
  const p = new Pixels(width, height)
  const { nodes, edges } = layoutNodes(activity, width, height, angle)

  // Draw edges first (behind nodes)
  for (const edge of edges) {
    const from = nodes.find(n => n.id === edge.from)
    const to = nodes.find(n => n.id === edge.to)
    if (!from || !to) continue
    const changed = from.kind === 'file' || from.kind === 'commit' || to.kind === 'file' || to.kind === 'commit'
    p.line(Math.round(from.x), Math.round(from.y), Math.round(to.x), Math.round(to.y), changed ? MID : DIM, 1)
  }

  // Draw nodes
  for (const node of nodes) {
    const x = Math.round(node.x)
    const y = Math.round(node.y)

    switch (node.kind) {
      case 'session':
        p.circle(x, y, 10, BRIGHT, true)
        p.circle(x, y, 14, MID, false)
        p.text(node.label, x, y - 4, 10, BRIGHT, 'center')
        if (node.edits != null && node.edits > 0) {
          p.text(String(node.edits), x, y + 16, 10, MID, 'center')
        }
        break
      case 'file': {
        const edited = node.edits != null && node.edits > 0
        if (edited) {
          p.rect(x - 4, y - 4, 8, 8, BRIGHT)
          p.text(node.label.slice(0, 12), x + 8, y - 4, 10, MID)
          p.text(`x${node.edits}`, x + 4, y + 8, 8, DIM)
        } else {
          p.circle(x, y, 3, DIM, true)
          p.text(node.label.slice(0, 12), x + 6, y - 4, 9, DIM)
        }
        break
      }
      case 'tool':
        p.circle(x, y, 4, MID, true)
        p.text(node.label.slice(0, 8), x + 6, y - 4, 9, DIM)
        break
      case 'commit':
        p.rect(x - 2, y - 2, 4, 4, MID)
        p.text(node.label, x + 5, y - 3, 8, DIM)
        break
      case 'changed':
        // Summary node: larger bright block
        p.rect(x - 10, y - 6, 20, 12, BRIGHT)
        p.text(node.label, x, y - 2, 10, BRIGHT, 'center')
        break
    }
  }

  p.quantize()
  return p
}