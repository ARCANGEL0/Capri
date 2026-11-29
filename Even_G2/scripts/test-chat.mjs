// Regression tests for the glasses chat pipeline.
// Run with: npm test
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const dir = await mkdtemp(join(tmpdir(), 'capri-chat-'))
try {
  await build({
    entryPoints: [
      'src/agent-output.ts',
      'src/agent-presentation.ts',
      'src/chat-view.ts',
      'src/review-text.ts',
      'src/session-order.ts',
      'src/phone-draft.ts',
      'src/gesture.ts',
      'src/hud-text.ts',
      'src/input-router.ts',
      'src/event-intent.ts',
      'src/runtime-choice.ts',
      'src/transcript-history.ts',
      'src/stt.ts',
    ],
    outdir: dir,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    bundle: true,
    logLevel: 'silent',
  })
  const { AgentOutput } = await import(pathToFileURL(join(dir, 'agent-output.js')).href)
  const { presentAgentScreen, detectInteractivePrompt } = await import(pathToFileURL(join(dir, 'agent-presentation.js')).href)
  const { maxScrollOffset, pageFromEnd, transcriptLines: turnLines, turnTranscript, wrapLine, CHAT_WIDTH_PX, MAX_BODY_LINES } = await import(pathToFileURL(join(dir, 'chat-view.js')).href)
  const { maxReviewOffset, reviewBody } = await import(pathToFileURL(join(dir, 'review-text.js')).href)
  const { sortSessionsByLastUsed, updatedAtMs } = await import(pathToFileURL(join(dir, 'session-order.js')).href)
  const { draftTextForSubmit } = await import(pathToFileURL(join(dir, 'phone-draft.js')).href)
  const { interactionActive, moveSelection, shouldDeliverSwipe, swipePageDelta } = await import(pathToFileURL(join(dir, 'gesture.js')).href)
  const { approvalTexts, liveTexts } = await import(pathToFileURL(join(dir, 'hud-text.js')).href)
  const { resolveTapIndex } = await import(pathToFileURL(join(dir, 'input-router.js')).href)
  const { eventTypeOf, isEventType, menuIDFromEvent } = await import(pathToFileURL(join(dir, 'event-intent.js')).href)
  const { runtimeChoices } = await import(pathToFileURL(join(dir, 'runtime-choice.js')).href)
  const { historyLines, historyHasTurn, historyReplyAfterUser, mergeTranscript } = await import(pathToFileURL(join(dir, 'transcript-history.js')).href)
  const { pcmStats, normalizePcm16, resamplePcm16, pcmBytesToWav } = await import(pathToFileURL(join(dir, 'stt.js')).href)

  const samplesToBytes = (samples) => {
    const bytes = new Uint8Array(samples.length * 2)
    const view = new DataView(bytes.buffer)
    samples.forEach((sample, index) => view.setInt16(index * 2, sample, true))
    return bytes
  }
  const bytesToSamples = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return Array.from({ length: Math.floor(bytes.byteLength / 2) }, (_, index) => view.getInt16(index * 2, true))
  }

  // Cursor-left redraws must replace text, not concatenate it.
  const redraw = new AgentOutput()
  redraw.feed('Hello world\u001b[5Dthere\n')
  assert.equal(redraw.text(), 'Hello there', 'CSI cursor-left should overwrite the old fragment')

  // A carriage-return redraw must not leave the old tail behind.
  const carriage = new AgentOutput()
  carriage.feed('loading...\rDone\n')
  assert.equal(carriage.text(), 'Done', 'bare CR should restart the current line')

  // Erase-line redraws must not leave the previous line behind.
  const erased = new AgentOutput()
  erased.feed('working...\u001b[2Kdone\n')
  assert.equal(erased.text(), 'done', 'CSI erase line should drop the old fragment')

  // OSC title updates and colour codes carry no visible text.
  const noise = new AgentOutput()
  noise.feed('\u001b]0;Capri\u0007\u001b[31mIt is available\u001b[0m to beta testers.\n')
  assert.equal(noise.text(), 'It is available to beta testers.')

  // A control sequence split across network chunks must still be applied.
  const streamed = new AgentOutput()
  streamed.feed('Hello world\u001b')
  streamed.feed('[5Dthere\n')
  assert.equal(streamed.text(), 'Hello there')

  // Tool calls and their output stay out of the reply; only prose remains.
  const transcript = [
    '● Bash(npm run build)',
    '⎿  exit code: 0',
    '● It is available to active beta testers; public release requires portal review.',
    '● It uses the shared app-server path.',
  ].join('\n')
  const presentation = presentAgentScreen(transcript)
  assert.match(presentation.response, /public release requires portal review/)
  assert.match(presentation.response, /shared app-server path/)
  assert.doesNotMatch(presentation.response, /npm run build|exit code/i)
  assert.match(presentation.action, /RUNNING|TOOL DONE/)

  // Spaces in ordinary prose are preserved verbatim; no camelCase mangling.
  const reply = presentAgentScreen('● Use getUserInfo before calling requestJson.\n').response
  assert.equal(reply, 'Use getUserInfo before calling requestJson.')

  // Codex's new-hook review screen is a selector, not a chat prompt. It must
  // be surfaced as three choices so sends are not typed into the selector.
  const hookPrompt = detectInteractivePrompt([
    'Hooks need review',
    '11 hooks are new or changed. Hooks can run outside the sandbox after you trust them.',
    '› 1. Review hooks 2. Trust all and continue3.Continuewithouttrusting(hookswon\'trun)enter confirm · esc skip',
  ].join('\n'))
  assert.ok(hookPrompt)
  assert.deepEqual(hookPrompt.options.map((option) => option.id), ['1', '2', '3'])
  assert.match(hookPrompt.options[2].label, /without trusting/i)

  // Chat paging must scroll the whole transcript, not just the last reply.
  const transcriptLines = Array.from({ length: 40 }, (_, index) => `line ${index}`)
  assert.equal(maxScrollOffset(transcriptLines.length, 7), 33)
  assert.deepEqual(pageFromEnd(transcriptLines, 14, 7), transcriptLines.slice(19, 26))
  assert.deepEqual(pageFromEnd(transcriptLines, 999, 7), transcriptLines.slice(0, 7))

  // Session pages are strict last-used: harness identity never outranks recency.
  const now = Date.now()
  const sessions = [
    { agent: 'opencode', id: 'stale-opencode', updatedAt: (now - 30 * 86_400_000) / 1000 },
    { agent: 'claude', id: 'fresh-claude', updatedAt: now - 60_000 },
    { agent: 'codex', id: 'middle-codex', updatedAt: now - 3_600_000 },
    { agent: 'nclaude', id: 'missing-time' },
  ]
  assert.equal(updatedAtMs(1_700_000_000), 1_700_000_000_000)
  assert.deepEqual(
    sortSessionsByLastUsed(sessions).map((session) => session.id),
    ['fresh-claude', 'middle-codex', 'stale-opencode', 'missing-time'],
  )

  // Rapid swipes must reach the app; only an exact echo is suppressed.
  const first = { type: 1, source: 'glasses', at: 1000 }
  assert.equal(shouldDeliverSwipe(first, 1, 'glasses', 1005), false)
  assert.equal(shouldDeliverSwipe(first, 2, 'glasses', 1005), true)
  assert.equal(shouldDeliverSwipe(first, 1, 'ring', 1005), true)
  assert.equal(shouldDeliverSwipe(first, 1, 'glasses', 1030), true)
  assert.equal(swipePageDelta(7), 14)
  assert.equal(interactionActive(1200, 1000), true)
  assert.equal(interactionActive(3000, 1000), false)

  // Lists advance exactly one row, so the selection never jumps 1 -> 3.
  assert.equal(moveSelection(0, 'down', 10), 1)
  assert.equal(moveSelection(1, 'down', 10), 2)
  assert.equal(moveSelection(1, 'up', 10), 0)
  assert.equal(moveSelection(0, 'up', 10), 0)
  assert.equal(moveSelection(9, 'down', 10), 9)
  assert.equal(moveSelection(3, 'down', 0), 0)

  // Turns stay chronological: a sent message is the bottom line until the
  // agent answers, then the answer is the bottom line.
  assert.deepEqual(
    turnLines(['first', 'second'], ['reply one']),
    ['YOU> first', 'AGENT> reply one', 'YOU> second'],
  )
  assert.deepEqual(
    turnLines(['first', 'second'], ['reply one', 'reply two']),
    ['YOU> first', 'AGENT> reply one', 'YOU> second', 'AGENT> reply two'],
  )

  // A reply still streaming when you send must stay above the new YOU> line,
  // and the new message must be the bottom line until its own reply arrives.
  assert.deepEqual(
    turnTranscript(
      [{ text: 'first', replyCount: 0 }, { text: 'second', replyCount: 1 }],
      ['reply one'],
    ),
    ['YOU> first', 'AGENT> reply one', 'YOU> second'],
  )
  assert.deepEqual(
    turnTranscript(
      [{ text: 'first', replyCount: 0 }, { text: 'second', replyCount: 1 }],
      ['reply one', 'reply two'],
    ),
    ['YOU> first', 'AGENT> reply one', 'YOU> second', 'AGENT> reply two'],
  )
  assert.deepEqual(
    turnTranscript([{ text: 'only', replyCount: 0 }], [], ['YOU> older']),
    ['YOU> older', 'YOU> only'],
  )

  // Wrapping uses real Even glyph pixels, not a guessed character count, so a
  // line cannot wrap twice and push the bottom row under the footer divider.
  const wrapped = wrapLine('YOU> ' + 'wide lettering '.repeat(12))
  assert.ok(wrapped.length > 1)
  assert.equal(MAX_BODY_LINES, 6)
  assert.ok(CHAT_WIDTH_PX <= 560)

  // The saved transcript is authoritative: a message written by another Claude
  // process on the same session must appear without being echoed twice.
  const saved = historyLines([
    { role: 'user', text: 'older question' },
    { role: 'assistant', text: 'older answer' },
    { role: 'user', text: 'Reply ok' },
  ])
  assert.deepEqual(saved, ['YOU> older question', 'AGENT> older answer', 'YOU> Reply ok'])
  assert.equal(historyHasTurn(saved, 'YOU>', 'Reply ok'), true)
  assert.equal(historyHasTurn(saved, 'YOU>', 'Reply okay'), false)
  assert.equal(historyReplyAfterUser(saved, 'Reply ok'), false)
  assert.deepEqual(
    mergeTranscript(saved, [{ text: 'Reply ok' }], ['older answer']),
    saved,
    'confirmed local lines must not be appended again',
  )
  assert.deepEqual(
    mergeTranscript(saved, [], []),
    saved,
  )
  const liveStream = historyLines([{ role: 'user', text: 'Reply ok' }])
  assert.deepEqual(
    mergeTranscript(liveStream, [{ text: 'Reply ok' }], ['Yes. The repo is at v1.2.73.']),
    ['YOU> Reply ok', 'AGENT> Yes. The repo is at v1.2.73.'],
  )
  assert.equal(
    historyReplyAfterUser([...saved, 'AGENT> Yes, confirmed.'], 'Reply ok'),
    true,
  )

  // Review is text-only: action rows stay visible while the transcript pages.
  const actions = [{ label: '> Send' }, { label: '  Cancel' }]
  const shortReview = reviewBody('alpha\nbeta\ngamma\ndelta', actions, 0, 0)
  assert.equal(shortReview.length, 7)
  assert.deepEqual(shortReview.slice(-3), ['──────────', '▶ Send', '  Cancel'])
  assert.deepEqual(shortReview.slice(0, 4), ['alpha', 'beta', 'gamma', 'delta'])
  assert.equal(reviewBody('alpha\nbeta\ngamma\ndelta', actions, 1, 0).at(-1), '▶ Cancel')
  const longTranscript = Array.from({ length: 12 }, (_, index) => `line ${index}`).join('\n')
  assert.equal(maxReviewOffset(longTranscript, actions.length), 8)
  assert.deepEqual(reviewBody(longTranscript, actions, 0, 0).slice(0, 4), ['line 8', 'line 9', 'line 10', 'line 11'])
  assert.deepEqual(reviewBody(longTranscript, actions, 0, 8).slice(0, 4), ['line 0', 'line 1', 'line 2', 'line 3'])

  // Gesture acknowledgement is a cheap text write, no canvas/tile repaint.
  const ackText = liveTexts({
    title: 'CAPRI',
    lines: ['AGENT> ready'],
    active: true,
    status: 'LIVE',
    footer: { left: 'LIVE  ·  TAP TO TALK' },
  }, true)
  assert.equal(ackText.hint, '› LIVE  ·  TAP TO TALK')
  assert.equal(ackText.body, 'AGENT> ready')

  // Input-needed screens use the same text-only layout, so the highlighted
  // option moves with swipes and stays visible even in a long selector.
  const inputOptions = [
    { id: '1', label: 'Review hooks' },
    { id: '2', label: 'Trust all and continue' },
    { id: '3', label: 'Continue without trusting' },
  ]
  const firstOption = approvalTexts({
    title: 'INPUT NEEDED',
    prompt: 'Hooks need review',
    options: inputOptions,
    selected: 0,
    status: 'INPUT NEEDED  ·  SELECT AN OPTION',
  }, true)
  assert.equal(firstOption.hint, '› SWIPE SCROLL  ·  TAP SELECT  ·  2× RETURN')
  assert.match(firstOption.body, /▶ Review hooks/)
  assert.match(firstOption.body, /· Trust all and continue/)
  const secondOption = approvalTexts({
    title: 'INPUT NEEDED',
    prompt: 'Hooks need review',
    options: inputOptions,
    selected: 1,
  })
  assert.match(secondOption.body, /▶ Trust all and continue/)
  assert.doesNotMatch(secondOption.body, /▶ Review hooks/)
  const longOptions = Array.from({ length: 7 }, (_, index) => ({ id: String(index), label: `Option ${index}` }))
  const longOption = approvalTexts({ title: 'INPUT NEEDED', prompt: 'Choose', options: longOptions, selected: 6 })
  assert.match(longOption.body, /▶ Option 6/)
  assert.ok(longOption.body.split('\n').length <= 6)

  // The transcript Send button and the typed composer take different sources.
  assert.equal(draftTextForSubmit('TRANSCRIPT READY  ·  SEND OR CANCEL', 'ship it', ''), 'ship it')
  assert.equal(draftTextForSubmit('LIVE  ·  TAP TO TALK', 'old transcript', 'typed message'), 'typed message')

  // Live glasses PCM is s16le bytes. Quiet speech is boosted within a hard cap,
  // healthy audio is left alone, and Arc.xApi gets the rate of its passing test.
  const quiet = samplesToBytes([800, -800, 1200, -400])
  const quietStats = pcmStats(quiet)
  assert.equal(quietStats.samples, 4)
  assert.equal(quietStats.peak, 1200)
  assert.equal(pcmStats(normalizePcm16(quiet)).peak, 14000, 'quiet speech should reach the target peak')
  const healthy = samplesToBytes([19000, -19000])
  assert.deepEqual(bytesToSamples(normalizePcm16(healthy)), [19000, -19000], 'healthy audio must not be attenuated')
  const silence = samplesToBytes([20, -20])
  assert.deepEqual(bytesToSamples(normalizePcm16(silence)), [20, -20], 'near-silence must not be amplified')
  assert.deepEqual(
    bytesToSamples(resamplePcm16(samplesToBytes([0, 1000, 2000, 3000]), 4, 8)),
    [0, 500, 1000, 1500, 2000, 2500, 3000, 3000],
  )
  const wavView = new DataView(await pcmBytesToWav(samplesToBytes([1, -2]), 22050).arrayBuffer())
  assert.equal(wavView.getUint32(24, true), 22050)
  assert.equal(wavView.getUint32(40, true), 4)
  assert.equal(wavView.getInt16(44, true), 1)
  assert.equal(wavView.getInt16(46, true), -2)

  // Text-only review has no native list, so unmatched host indices must fall
  // back to the app's selection instead of dropping the Send tap.
  const reviewRows = [{ label: '> Send' }, { label: '  Cancel' }]
  assert.equal(resolveTapIndex(reviewRows, undefined, undefined, 0), 0)
  assert.equal(resolveTapIndex(reviewRows, undefined, -1, 0), 0)
  assert.equal(resolveTapIndex(reviewRows, 'Send', undefined, 0), 0)
  assert.equal(resolveTapIndex(reviewRows, '▶ Cancel', undefined, 0), 1)
  assert.equal(resolveTapIndex(reviewRows, undefined, 99, 0), 0)
  assert.equal(resolveTapIndex(reviewRows, undefined, 1, 0), 1)
  assert.equal(resolveTapIndex([], undefined, 0, 0), -1)

  // A tap can arrive on either legacy envelope with eventType omitted (0).
  assert.equal(eventTypeOf(undefined), null)
  assert.equal(isEventType({ sysEvent: {} }, 0), true)
  assert.equal(isEventType({ textEvent: {} }, 0), true)
  assert.equal(isEventType({ audioEvent: {} }, 0), false)
  assert.equal(isEventType({ textEvent: { eventType: 2 } }, 0), false)
  assert.equal(isEventType({ sysEvent: { eventType: 3 } }, 3), true)
  assert.equal(menuIDFromEvent({ menuItemClickEvent: { itemID: 2 } }), 2)
  assert.equal(menuIDFromEvent({ menuItemClickEvent: { itemID: '4' } }), 4)
  assert.equal(menuIDFromEvent({}), undefined)

  // Saved Claude sessions always offer both runners, even with a cold cache.
  assert.deepEqual(runtimeChoices({ agent: 'claude' }).map((choice) => choice.runtime), ['claude', 'nclaude'])
  assert.deepEqual(runtimeChoices({ agent: 'claude', runtime: 'nclaude' }).map((choice) => choice.label), ['NCLAUDE / NVIDIA', 'CLAUDE'])
  assert.deepEqual(runtimeChoices({ agent: 'codex' }), [{ runtime: 'codex', label: 'CODEX', detail: '' }])

  console.log('chat, scroll, session, menu, mic and runtime regressions passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
