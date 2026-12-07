// Page layouts the Capri lens switches between.
//
// The Even host turns every image into raw pixels before sending it, so a send
// costs its area, not its PNG size. Dashboard pages draw art edge to edge and
// need all four full tiles. List and detail pages sit in a Box: small header
// art with corner brackets, firmware text everywhere else. Switching layouts
// rebuilds the page, which blanks the old art for free.

import { TILES, type Tile } from './canvas'
import { BOX, TEXT_BOXES, type TextBox, type TextSlot } from './pages'

export interface LineBox {
  id: number
  name: string
  x: number
  y: number
  width: number
  height: number
  color: number
}

export interface Layout {
  key: 'full' | 'live' | 'list' | 'box' | 'splash' | 'devices' | 'briefing' | 'working'
  images: readonly Tile[]
  texts: Partial<Record<TextSlot, TextBox>>
  lines: readonly LineBox[]
}

export const FULL_LAYOUT: Layout = { key: 'full', images: TILES, texts: {}, lines: [] }

// Chat/terminal is text-only on purpose. Swiping rewrites one firmware text
// container instead of uploading four image tiles over BLE, which is what made
// gestures feel a page behind.
export const LIVE_LAYOUT: Layout = {
  key: 'live',
  images: [],
  texts: {
    count: { id: 11, name: 'live-status', x: 8, y: 4, width: 560, height: 30, color: 4 },
    body: { id: 12, name: 'live-body', x: 8, y: 42, width: 560, height: 174, color: 4 },
    hint: { id: 13, name: 'live-footer', x: 8, y: 232, width: 560, height: 34, color: 2 },
  },
  lines: [{ id: 14, name: 'live-rule', x: 8, y: 222, width: 560, height: 2, color: 9 }],
}

// Lists keep their text in a firmware text container so selection swipes
// update one payload instead of uploading image tiles over BLE. No images.
export const LIST_LAYOUT: Layout = {
  key: 'list',
  images: [],
  texts: {
    count: { id: 6, name: 'count', x: 420, y: 2, width: 146, height: 30, color: 4 },
    body: { id: 7, name: 'list-body', x: 14, y: 48, width: 548, height: 170, color: 4 },
    hint: { id: 8, name: 'hint', x: 14, y: 232, width: 552, height: 34, color: 2 },
  },
  lines: [{ id: 10, name: 'rule', x: 4, y: 44, width: 568, height: 2, color: 9 }],
}

const HEADER_H = 48

export const BOX_LAYOUT: Layout = {
  key: 'box',
  images: [
    { id: 2, name: 'head-l', x: 0, y: 0, width: 288, height: HEADER_H },
    { id: 3, name: 'head-r', x: 288, y: 0, width: 288, height: HEADER_H },
    { id: 4, name: 'rows-a', x: 8, y: 54, width: 56, height: 135 },
    { id: 5, name: 'rows-b', x: 8, y: 189, width: 56, height: 27 },
  ],
  texts: TEXT_BOXES,
  lines: [{ id: 10, name: 'rule', x: BOX.x0, y: BOX.y1, width: BOX.x1 - BOX.x0, height: 2, color: 9 }],
}

export const SPLASH_MARK: Tile = { id: 2, name: 'mark', x: 0, y: 0, width: 576, height: 288 }

export const SPLASH_LAYOUT: Layout = {
  key: 'splash',
  images: TILES,
  texts: {},
  lines: [],
}

// Working screen: top bar with status + time, left column activity list with
// status markers, right column graph image tile, bottom left elapsed/stats.
export const WORKING_LAYOUT: Layout = {
  key: 'working',
  images: [
    { id: 30, name: 'graph', x: 288, y: 48, width: 288, height: 144 },
  ],
  texts: {
    count: { id: 31, name: 'working-top', x: 8, y: 4, width: 560, height: 30, color: 4 },
    body: { id: 32, name: 'working-body', x: 8, y: 48, width: 272, height: 174, color: 4 },
    hint: { id: 33, name: 'working-stats', x: 8, y: 232, width: 560, height: 34, color: 2 },
  },
  lines: [{ id: 34, name: 'working-rule', x: 8, y: 44, width: 560, height: 2, color: 9 }],
}

// Device list is text-only too: rows render as firmware text so selection
// changes don't require uploading four image tiles over BLE.
export const DEVICES_LAYOUT: Layout = {
  key: 'devices',
  images: [],
  texts: {
    count: { id: 21, name: 'count', x: 420, y: 2, width: 146, height: 30, color: 4 },
    body: { id: 22, name: 'body', x: 26, y: 48, width: 522, height: 160, color: 4 },
    hint: { id: 23, name: 'hint', x: 14, y: 232, width: 552, height: 34, color: 2 },
  },
  lines: [{ id: 24, name: 'rule', x: 4, y: 44, width: 568, height: 2, color: 9 }],
}

// Session briefing: constellation image on the left 2/3, breakdown text on the right 1/3.
export const BRIEFING_LAYOUT: Layout = {
  key: 'briefing',
  images: [
    { id: 30, name: 'constellation', x: 0, y: 48, width: 288, height: 144 },
  ],
  texts: {
    count: { id: 31, name: 'brief-title', x: 8, y: 4, width: 560, height: 30, color: 4 },
    body: { id: 32, name: 'brief-body', x: 296, y: 48, width: 272, height: 174, color: 4 },
    hint: { id: 33, name: 'brief-hint', x: 8, y: 232, width: 560, height: 34, color: 2 },
  },
  lines: [{ id: 34, name: 'brief-rule', x: 8, y: 222, width: 560, height: 2, color: 9 }],
}
