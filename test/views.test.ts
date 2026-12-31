import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import type { TUI } from '@earendil-works/pi-tui'
import { Screen } from '../src/screen.ts'
import { wantedFrom } from '../src/specs.ts'
import { attachLooks, type Host, show, update } from '../src/tools.ts'
import { Views } from '../src/views.ts'

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-tg.mjs')
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  delete process.env.FAKE_TG
  delete process.env.FAKE_TG_LOG
})

function setup({ draws = true, liveViews = 6 } = {}) {
  const cacheDirectory = mkdtempSync(join(tmpdir(), 'pi-tgk-'))
  const log = join(cacheDirectory, 'requests')
  process.env.FAKE_TG_LOG = log
  const written: string[] = []
  const tui = {
    mode: 'fullscreen',
    terminal: { rows: 40, columns: 100, write: (data: string) => written.push(data) },
    requestRender() {},
  }
  const screen = new Screen()
  screen.graphics = { mode: draws ? 'png' : 'none', tmux: false, terminal: 'test', reason: '' }
  screen.attach(tui as unknown as TUI)
  const views = new Views({
    screen,
    cacheDirectory,
    liveViews,
    idleMinutes: 10,
    locate: async () => FAKE,
    theme: () => ({ scheme: 'dark', background: null }),
    copy: () => {},
  })
  cleanups.push(async () => {
    await views.stop()
    rmSync(cacheDirectory, { recursive: true, force: true })
  })
  const host: Host = {
    views,
    cacheDirectory,
    confirm: 'never',
    approved: false,
    canDraw: () => screen.canDraw,
    progress: new Set(),
  }
  const requests = () =>
    !existsSync(log)
      ? []
      : readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line))
  return { views, screen, tui, written, host, requests }
}

const tuiContext = { cwd: '/w', mode: 'tui', hasUI: true } as never
const printContext = { cwd: '/w', mode: 'print', hasUI: false } as never
const until = async (done: () => boolean) => {
  for (let tries = 0; !done(); tries += 1) {
    assert.ok(tries < 200, 'timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('showing a chart draws it and acknowledges the frame', async () => {
  const { views, written, host, requests } = setup()
  const result = await show(host, { chart: { series: [] } }, undefined, undefined, tuiContext)
  const view = views.get(result.details.view!)!
  assert.match((result.content[0] as { text: string }).text, /Shown inline/)
  assert.equal(view.status, 'live')
  assert.ok(written[0]!.includes(`i=${view.images.inline}`))
  await until(() => requests().some(request => request.op === 'ack'))
  assert.deepEqual(
    requests().find(request => request.op === 'ack'),
    { op: 'ack', view: view.id, frame: 1, shown: true, credit: true },
  )
})

test('look goes to the model without becoming part of the drawn result', async () => {
  const { host } = setup()
  const { content, details } = await show(host, { chart: {}, look: true }, undefined, undefined, tuiContext)
  assert.deepEqual(
    content.map(block => block.type),
    ['text'],
  )
  const messages = [{ role: 'toolResult', toolName: 'tgk_show', content, details }]
  assert.equal(await attachLooks(messages), true)
  assert.deepEqual(
    (messages[0]!.content as Array<{ type: string }>).map(block => block.type),
    ['text', 'image'],
  )
  assert.equal(content.length, 1)
})

test('without a terminal, look returns the picture directly', async () => {
  const { host } = setup({ draws: false })
  const { content } = await show(host, { chart: {}, look: true }, undefined, undefined, printContext)
  assert.deepEqual(
    content.map(block => block.type),
    ['text', 'image'],
  )
  assert.match((content[0] as { text: string }).text, /Saved as .*\.png/)
})

test('failures and page errors reach the model', async () => {
  const { host } = setup()
  await assert.rejects(
    show(host, { image: 'missing.png' }, undefined, undefined, tuiContext),
    /Couldn't show the Image: No such file/,
  )
  const { content } = await show(host, { html: '<script>throw 1</script>' }, undefined, undefined, tuiContext)
  assert.match((content[0] as { text: string }).text, /Errors reported while rendering:\n- boom/)
})

test('updates check the kind of view', async () => {
  const { host, requests } = setup()
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext)
  const view = details.view!
  await assert.rejects(update(host, { view: 'nope', reload: true }, undefined, tuiContext), /no view "nope"/)
  await assert.rejects(update(host, { view }, undefined, tuiContext), /Nothing to update/)
  await assert.rejects(update(host, { view, reload: true }, undefined, tuiContext), /only work on pages/)
  await update(host, { view, append: { seriesIndex: 0, data: [1] } }, undefined, tuiContext)
  assert.deepEqual(requests().find(request => request.op === 'update').update, { appendData: { seriesIndex: 0, data: [1] } })
})

test('the oldest views freeze past the limit, and images do not count', async () => {
  const { views, host } = setup({ liveViews: 2 })
  const ids: string[] = []
  for (const input of [{ image: 'a.png' }, { chart: {} }, { chart: {} }, { chart: {} }]) {
    ids.push((await show(host, input, undefined, undefined, tuiContext)).details.view!)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.deepEqual(
    ids.map(id => views.get(id)!.open),
    [true, false, true, true],
  )
})

test('full screen uses its own image and leaves the inline one alone', async () => {
  const { views, written, host } = setup()
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext)
  const view = views.get(details.view!)!
  const inline = view.cells.inline
  written.length = 0
  await views.openFull(view, { cols: 100, rows: 38 })
  await until(() => written.some(data => data.includes(`i=${view.images.full}`)))
  assert.deepEqual(view.cells, { inline, full: { cols: 100, rows: 38 } })
  views.closeFull(view)
  assert.ok(written.at(-1)!.includes(`a=d,d=I,i=${view.images.full}`))
  await until(() => written.at(-1)!.includes(`i=${view.images.inline}`))
})

test('a restored view draws its saved picture, again after a mode switch, and runs only when asked', async () => {
  const { views, tui, written, host } = setup()
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext)
  await views.stop()
  const screen = new Screen()
  screen.graphics = { mode: 'png', tmux: false, terminal: '', reason: '' }
  screen.attach(tui as unknown as TUI)
  const later = new Views({
    screen,
    cacheDirectory: host.cacheDirectory,
    liveViews: 6,
    idleMinutes: 10,
    locate: async () => assert.fail('started the renderer'),
    theme: () => ({ scheme: null, background: null }),
    copy: () => {},
  })
  const view = later.restore(details.view!, wantedFrom({ chart: {} }, '/w'), details.cells)
  written.length = 0
  later.ensureDrawn(view)
  later.ensureDrawn(view)
  await until(() => written.length === 1)
  tui.mode = 'regular'
  later.ensureDrawn(view)
  await until(() => written.length === 2)
  assert.equal(view.status, 'asleep')
})

test('renderer problems are explained, and it recovers', async () => {
  const { host, views } = setup()
  process.env.FAKE_TG = 'broken'
  await assert.rejects(show(host, { chart: {} }, undefined, undefined, tuiContext), /exited with code 1: Error: no GPU today/)
  process.env.FAKE_TG = 'old'
  await assert.rejects(show(host, { chart: {} }, undefined, undefined, tuiContext), /protocol 1\.1, but pi-tgk needs 1\.3/)
  delete process.env.FAKE_TG
  await assert.rejects(show(host, { url: 'crash' }, undefined, undefined, tuiContext), /exited with code 3/)
  await show(host, { chart: {} }, undefined, undefined, tuiContext)
  assert.equal(views.renderer.running, true)
})

test('confirm asks, remembers, and refuses when nobody can answer', async () => {
  const { host } = setup()
  host.confirm = 'remote'
  await assert.rejects(show(host, { url: 'https://example.com' }, undefined, undefined, printContext), /approval/)
  await show(host, { url: 'http://localhost:3000' }, undefined, undefined, printContext)
  const answers = ["Don't show", 'Show, and stop asking this session']
  const asking = {
    cwd: '/w',
    mode: 'tui',
    hasUI: true,
    ui: { select: async () => answers.shift() ?? assert.fail('asked again') },
  } as never
  await assert.rejects(show(host, { url: 'https://example.com' }, undefined, undefined, asking), /chose not to/)
  await show(host, { url: 'https://example.com' }, undefined, undefined, asking)
  await show(host, { url: 'https://example.com' }, undefined, undefined, asking)
})

test('a frame that no longer fits is refused, then asked for again', async () => {
  const { views, written, host, requests } = setup()
  const { details } = await show(host, { chart: { fake: 'wrong-frame' } }, undefined, undefined, tuiContext)
  await until(() => written.length === 1)
  const acks = requests()
    .filter(request => request.op === 'ack')
    .map(({ shown, credit }) => ({ shown, credit }))
  assert.deepEqual(acks[0], { shown: false, credit: false })
  const { cols, rows } = views.get(details.view!)!.cells.inline!
  assert.ok(written[0]!.includes(`c=${cols},r=${rows},`))
})

test('a layout for a size nobody asked for is ignored', async () => {
  const { views, host } = setup()
  const { details } = await show(host, { chart: { fake: 'late-layout' } }, undefined, undefined, tuiContext)
  assert.equal(details.cells!.cols, 98)
  assert.deepEqual(views.get(details.view!)!.cells.inline, details.cells)
})

test('a failed view gives its browser back', async () => {
  const { host, requests } = setup()
  await assert.rejects(show(host, { chart: { fake: 'fatal' } }, undefined, undefined, tuiContext), /Couldn't show the Chart/)
  await until(() => requests().some(request => request.op === 'freeze'))
})

test('aborting stops the wait, both while drawing and while starting', async () => {
  const { host, requests, views } = setup()
  await views.renderer.start()
  const drawing = new AbortController()
  const started = Date.now()
  const showing = show(host, { chart: { fake: 'slow' } }, drawing.signal, undefined, tuiContext)
  await until(() => requests().some(request => request.op === 'open'))
  drawing.abort()
  const { content } = await showing
  assert.match((content[0] as { text: string }).text, /still loading/)
  const stuck = new Views({
    screen: new Screen(),
    cacheDirectory: host.cacheDirectory,
    liveViews: 6,
    idleMinutes: 10,
    locate: () => new Promise(() => {}),
    theme: () => ({ scheme: null, background: null }),
    copy: () => {},
  })
  const starting = new AbortController()
  setTimeout(() => starting.abort(), 50)
  await assert.rejects(show({ ...host, views: stuck }, { chart: {} }, starting.signal, undefined, tuiContext), /Cancelled/)
  assert.ok(Date.now() - started < 6000)
})

test('parallel calls all finish before any view is frozen', async () => {
  const { views, host } = setup({ liveViews: 2 })
  const results = await Promise.all(
    [1, 2, 3, 4].map(() => show(host, { chart: {}, look: true }, undefined, undefined, tuiContext)),
  )
  assert.ok(results.every(({ details }) => details.look !== undefined && details.cells !== undefined))
  assert.equal(views.list().filter(view => view.open).length, 2)
})

test('a new renderer process is told about earlier updates', async () => {
  const { views, host, requests } = setup()
  const { details } = await show(host, { chart: {} }, undefined, undefined, tuiContext)
  await update(host, { view: details.view!, option: { title: {} } }, undefined, tuiContext)
  await views.stop()
  await views.run(views.get(details.view!)!)
  await until(() => requests().filter(request => request.op === 'update').length === 2)
  assert.deepEqual(
    requests()
      .map(request => request.op)
      .filter(op => op === 'open' || op === 'update'),
    ['open', 'update', 'open', 'update'],
  )
})

test('a start after a stop is not cancelled by it', async () => {
  const { views } = setup()
  const first = views.renderer.start()
  const stopped = views.stop()
  const second = views.renderer.start()
  await assert.rejects(first, /stopped/)
  await Promise.all([stopped, second])
  assert.equal(views.renderer.running, true)
})

test('views left alone freeze, but pages and feeds stay live', async () => {
  const { views, host } = setup()
  const open: string[] = []
  for (const input of [{ chart: {} }, { chart: {}, feed: 'x.jsonl' }, { url: 'localhost:3000' }]) {
    open.push((await show(host, input, undefined, undefined, tuiContext)).details.view!)
  }
  const live = () => open.map(id => views.get(id)!.open)
  views.sweep(Date.now() + 9 * 60_000)
  assert.deepEqual(live(), [true, true, true])
  views.sweep(Date.now() + 11 * 60_000)
  assert.deepEqual(live(), [false, true, true])
})
