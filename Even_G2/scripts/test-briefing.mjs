// Regression tests for the glasses session briefing and 3D constellation.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'capri-briefing-'))
try {
  // constellation.ts transitively imports session-activity.ts; hud-text.ts is standalone.
  await build({
    absWorkingDir: srcRoot,
    entryPoints: ['glasses/hud/constellation.ts', 'session-activity.ts', 'hud-text.ts'],
    outdir: dir,
    outbase: srcRoot,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    bundle: true,
    logLevel: 'silent',
    loader: { '.woff2': 'empty' },
  })
  const { extractActivity } = await import(pathToFileURL(join(dir, 'session-activity.js')).href)
  const { layoutNodes } = await import(pathToFileURL(join(dir, 'glasses/hud/constellation.js')).href)
  const { briefingTexts } = await import(pathToFileURL(join(dir, 'hud-text.js')).href)
  const { measureTextWrap } = await import(new URL('../node_modules/@evenrealities/pretext/dist/font_measure.js', import.meta.url).href)

  const activity = extractActivity([
    '● Edit(src/main.ts)',
    '● Edit(src/main.ts)',
    '● Write(file_path="/tmp/example.ts")',
    '● Bash(npm test)',
    '[main abc1234] fix session send path',
  ].join('\n'))
  assert.equal(activity.files.find(file => file.path === 'src/main.ts')?.edits, 2)
  assert.equal(activity.files.find(file => file.path === '/tmp/example.ts')?.edits, 1)
  assert.equal(activity.tools.find(tool => tool.name === 'Bash')?.count, 1)
  assert.equal(activity.totalCommits, 1)
  assert.equal(activity.commits[0].hash, 'abc1234')

  const manyFiles = Array.from({ length: 14 }, (_, index) => `● Edit(src/file-${index}.ts)`).join('\n')
  assert.equal(extractActivity(manyFiles).totalEdits, 14, 'totals must include files beyond the display limit')

  const first = layoutNodes(activity, 288, 144, 0)
  const rotated = layoutNodes(activity, 288, 144, Math.PI / 2)
  assert.ok(first.nodes.length > 1)
  assert.ok(first.nodes.every(node => typeof node.z === 'number'), 'nodes must carry 3D depth')
  assert.ok(first.nodes.every(node => node.x >= 0 && node.x <= 288 && node.y >= 0 && node.y <= 144), 'nodes must stay in the image')
  assert.notDeepEqual(first.nodes.map(node => [node.x, node.y]), rotated.nodes.map(node => [node.x, node.y]), 'swipe rotation must change the projection')
  const ids = new Set(first.nodes.map(node => node.id))
  assert.ok(first.edges.every(edge => ids.has(edge.from) && ids.has(edge.to)), 'every edge must reference a real node')
  assert.deepEqual(layoutNodes(extractActivity(''), 288, 144).nodes.map(node => node.id), ['session'])

  const richActivity = {
    ...activity,
    tools: [{ name: 'Edit', count: 8 }, { name: 'Bash', count: 4 }, { name: 'Read', count: 3 }],
    commits: [
      { hash: 'abc1234', message: 'fix session send path', time: 1 },
      { hash: 'def5678', message: 'render activity constellation', time: 2 },
    ],
  }
  for (const page of ['activity', 'files', 'commits']) {
    const text = briefingTexts(richActivity, page)
    const lines = text.body.split('\n')
    assert.ok(lines.length <= 6, `${page} page must fit the six-line body container`)
    for (const line of lines) {
      assert.equal(measureTextWrap(line, 272).lineCount, 1, `${page} line must not wrap: ${line}`)
    }
    assert.match(text.hint, /TAP/)
    assert.match(text.hint, /SWIPE/)
  }
  assert.match(briefingTexts(richActivity, 'files').body, /main\.ts/)
  assert.match(briefingTexts(richActivity, 'commits').body, /abc1234/)

  console.log('briefing activity and 3D constellation regressions passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
