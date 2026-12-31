import assert from 'node:assert/strict'
import { test } from 'node:test'
import { visibleWidth } from '@earendil-works/pi-tui'
import { DEFAULTS, parseConfig } from '../src/config.ts'
import { DIACRITICS } from '../src/diacritics.ts'
import { keyFrom } from '../src/fullscreen.ts'
import { newImageId, placeholderRows, transmit } from '../src/kitty.ts'
import { chooseGraphics } from '../src/screen.ts'
import { inlineCells, isRemote, printable, rejectFunctionText, wantedFrom, wantedFromArgument } from '../src/specs.ts'

test('placeholder rows encode the id, row and column, and measure one cell each', () => {
  const rows = placeholderRows(0x123456, { cols: 4, rows: 2 })
  assert.equal(rows.length, 2)
  assert.ok(rows[1]!.startsWith(`\x1b[38;2;18;52;86m\u{10EEEE}${DIACRITICS[1]}${DIACRITICS[0]}`))
  assert.ok(rows.every(row => visibleWidth(row) === 4))
  assert.equal(visibleWidth(placeholderRows(0x123456, { cols: 100, rows: 1 }, 30)[0]!), 30)
  assert.deepEqual(placeholderRows(0x123456, { cols: 4, rows: 2 }, 0), [])
})

test('large PNGs are sent in chunks that join back together', () => {
  const png = 'A'.repeat(4096 * 2 + 8)
  const chunks = [...transmit(70000, { cols: 3, rows: 2 }, { png }).matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)]
  assert.equal(chunks.length, 3)
  assert.match(chunks[0]![1]!, /a=T,q=2,i=70000,p=1,U=1,c=3,r=2,f=100,m=1/)
  assert.match(chunks[2]![1]!, /m=0/)
  assert.equal(chunks.map(chunk => chunk[2]).join(''), png)
})

test('shared memory frames give their size, and tmux frames are wrapped', () => {
  const shm = transmit(70000, { cols: 3, rows: 2 }, { shm: '/x', format: 'rgb', width: 10, height: 5 })
  assert.match(shm, /f=24,t=s,s=10,v=5,S=150;L3g=/)
  const tmux = transmit(70000, { cols: 3, rows: 2 }, { png: 'AAAA' }, true)
  assert.ok(tmux.startsWith('\x1bPtmux;\x1b\x1b_G') && tmux.endsWith('\x1b\x1b\\\x1b\\'))
})

test('image ids need all three color channels and are never reused', () => {
  const first = newImageId(() => false)
  assert.ok(first >= 0x10000 && first <= 0xffffff)
  let calls = 0
  newImageId(() => ++calls < 3)
  assert.equal(calls, 3)
})

test('graphics need a terminal that draws placeholders', () => {
  const auto = { graphics: 'auto', transport: 'auto' } as const
  assert.equal(chooseGraphics({ TERM_PROGRAM: 'ghostty' }, auto).mode, 'shm')
  assert.equal(chooseGraphics({ TERM: 'xterm-kitty', SSH_TTY: '/dev/pts/1' }, auto).mode, 'png')
  assert.equal(chooseGraphics({ TERM_PROGRAM: 'iTerm.app' }, auto).mode, 'png')
  assert.equal(chooseGraphics({ TERM_PROGRAM: 'WezTerm' }, auto).mode, 'none')
  assert.equal(chooseGraphics({ TERM_PROGRAM: 'WezTerm' }, { ...auto, graphics: 'on' }).mode, 'png')
  assert.equal(chooseGraphics({ TERM_PROGRAM: 'ghostty' }, { ...auto, graphics: 'off' }).mode, 'none')
  assert.equal(chooseGraphics({}, auto, { client: 'xterm-ghostty', passthrough: true }).mode, 'png')
  assert.match(chooseGraphics({}, auto, { client: 'xterm-ghostty', passthrough: false }).reason, /allow-passthrough/)
})

test('input must name exactly one source', () => {
  assert.throws(() => wantedFrom({}, '/w'), /Provide one thing/)
  assert.throws(() => wantedFrom({ url: 'a.com', svg: '<svg/>' }, '/w'), /url and svg/)
  assert.throws(() => wantedFrom({ chart: '' }, '/w'), /ECharts/)
  assert.throws(() => wantedFrom({ html: '  ' }, '/w'), /non-empty/)
})

test('paths resolve against the working directory and addresses are left alone', () => {
  assert.equal(wantedFrom({ image: 'a/b.png' }, '/w').spec.image, '/w/a/b.png')
  assert.equal(wantedFrom({ image: '@b.svg' }, '/w').kind, 'svg')
  assert.equal(wantedFrom({ url: './x.html' }, '/w').spec.url, '/w/x.html')
  assert.equal(wantedFrom({ url: 'docs/x.html' }, '/w').spec.url, '/w/docs/x.html')
  assert.equal(wantedFrom({ url: 'localhost:3000' }, '/w').spec.url, 'localhost:3000')
  assert.equal(wantedFrom({ url: 'https://a.com/x.html' }, '/w').spec.url, 'https://a.com/x.html')
  assert.equal(wantedFrom({ chart: {}, feed: 'm.jsonl' }, '/w').spec.feed, '/w/m.jsonl')
})

test('/tgk picks the kind from the file name', () => {
  const read = () => '{"title":{"text":"T"}}'
  assert.equal(wantedFromArgument('x.json', '/w', read).kind, 'chart')
  assert.equal(wantedFromArgument('my shot.png', '/w', read).spec.image, '/w/my shot.png')
  assert.equal(wantedFromArgument('http://a.com/x.png', '/w', read).kind, 'page')
})

test('functions written as JSON strings are rejected, and ordinary text is not', () => {
  const reject = (chart: unknown) => rejectFunctionText(chart, 'chart', 'x')
  assert.throws(() => reject({ tooltip: { valueFormatter: '(v) => v + "ms"' } }), /chart\.tooltip\.valueFormatter/)
  assert.throws(
    () => reject({ series: [{ label: { formatter: 'function (p) { return p }' } }] }),
    /series\[0\]\.label\.formatter/,
  )
  reject({ title: { text: 'React => Vue' }, yAxis: { axisLabel: { formatter: '{value} ms' } }, xAxis: { data: ['x => y'] } })
})

test('loopback addresses are local and lookalikes are not', () => {
  for (const url of ['/w/x.html', 'file:///x', 'localhost:3000', 'http://127.0.0.1:8', 'http://[::1]/', 'http://app.localhost']) {
    assert.equal(isRemote(url), false, url)
  }
  for (const url of ['example.com', 'https://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://localhost@evil.com']) {
    assert.equal(isRemote(url), true, url)
  }
})

test('sizes stay on screen', () => {
  const chart = wantedFrom({ chart: {} }, '/w')
  assert.deepEqual(inlineCells(chart, 100, 50, { width: 10, height: 20 }), { cols: 100, rows: 19 })
  assert.equal(inlineCells(chart, 400, 50, { width: 10, height: 20 }).rows, 36)
  assert.equal(inlineCells({ ...chart, height: 90 }, 100, 40, { width: 10, height: 20 }).rows, 36)
})

test('bad settings are reported and the good ones kept', () => {
  const { config, problems } = parseConfig({ liveViews: 3, transport: 'carrier pigeon', colour: 1, idleMinutes: -1 })
  assert.deepEqual(config, { ...DEFAULTS, liveViews: 3 })
  assert.equal(problems.length, 3)
  assert.equal(parseConfig([]).problems.length, 1)
})

test('keys translate for the renderer', () => {
  const plain = { ctrl: false, shift: false, alt: false }
  assert.deepEqual(keyFrom('a'), { key: 'a', ...plain })
  assert.deepEqual(keyFrom('é'), { key: 'é', ...plain })
  assert.deepEqual(keyFrom(' '), { key: 'space', ...plain })
  assert.deepEqual(keyFrom('\r'), { key: 'return', ...plain })
  assert.deepEqual(keyFrom('\x1b[A'), { key: 'up', ...plain })
  assert.deepEqual(keyFrom('\x1b[5~'), { key: 'pageup', ...plain })
  assert.deepEqual(keyFrom('\x12'), { key: 'r', ...plain, ctrl: true })
  assert.deepEqual(keyFrom('\x1b[1;3D'), { key: 'left', ...plain, alt: true })
})

test('page text cannot carry escape sequences', () => {
  assert.equal(printable('a\x1b]52;c;x\x07b\nc\x9b31m'), 'a ]52;c;x b c 31m')
})
