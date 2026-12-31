// The two tools the model gets: tgk_show and tgk_update.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentToolResult, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import type { Cells } from './kitty.ts'
import {
  isPage,
  isRemote,
  KIND_NAMES,
  keepsOwnSize,
  printable,
  rejectFunctionText,
  type ShowInput,
  type Wanted,
  wantedFrom,
} from './specs.ts'
import type { Outcome, View, Views } from './views.ts'

export const SHOW = 'tgk_show'
export const UPDATE = 'tgk_update'

const SETTLE_MS = 8000
// The renderer answers within 5 seconds even if a page never goes quiet.
const LOOK_MS = 6000
const LOOK_WIDTH = 1280

/** Saved with the tool result, so a resumed session can show the picture again. */
export type Details = {
  view?: string
  cells?: Cells
  /** A PNG file for the model. Kept out of the result, which pi would draw under the live view. */
  look?: string
  /** What the renderer is doing, while the tool runs. */
  progress?: string
}

export const showParameters = Type.Object({
  chart: Type.Optional(
    Type.Union([Type.Object({}, { additionalProperties: true }), Type.String()], {
      description:
        "Apache ECharts option object, or JavaScript that assigns `option`. JSON can't hold functions: if you need a callback, pass the whole chart as JavaScript.",
    }),
  ),
  url: Type.Optional(Type.String({ description: 'Web page: https://…, http://localhost:3000, or a local .html file.' })),
  html: Type.Optional(
    Type.String({
      description:
        'Standalone HTML document with inline CSS/JS. Use var(--tgk-background) and var(--tgk-foreground) to match the terminal.',
    }),
  ),
  svg: Type.Optional(Type.String({ description: 'SVG markup, shown at its natural size. Include a viewBox.' })),
  image: Type.Optional(Type.String({ description: 'Path to an image file (PNG, JPEG, GIF, WebP, AVIF, SVG, …).' })),
  title: Type.Optional(Type.String({ description: 'Short caption.' })),
  height: Type.Optional(
    Type.Integer({ minimum: 2, maximum: 120, description: 'Height in terminal rows. Omit to size automatically.' }),
  ),
  feed: Type.Optional(
    Type.String({
      description:
        'Charts only: newline-delimited JSON file to follow. Each line is merged into the option, or adds points with {"appendData": {"seriesIndex": 0, "data": [...]}}.',
    }),
  ),
  zoom: Type.Optional(Type.Number({ minimum: 0.3, maximum: 5, description: 'Zoom for url and html.' })),
  look: Type.Optional(Type.Boolean({ description: 'Also return a PNG so you can check the result.' })),
})

export const updateParameters = Type.Object({
  view: Type.String({ description: 'View id returned by tgk_show.' }),
  option: Type.Optional(Type.Object({}, { additionalProperties: true, description: 'Charts: ECharts option to merge in.' })),
  append: Type.Optional(
    Type.Object(
      {},
      { additionalProperties: true, description: 'Charts: points to add, e.g. {"seriesIndex": 0, "data": [...]}.' },
    ),
  ),
  url: Type.Optional(Type.String({ description: 'Pages: go to this URL.' })),
  reload: Type.Optional(Type.Boolean({ description: 'Pages: reload.' })),
  look: Type.Optional(Type.Boolean({ description: 'Also return a PNG of the result.' })),
})

export type Host = {
  views: Views
  cacheDirectory: string
  canDraw: () => boolean
  confirm: 'never' | 'remote' | 'always'
  /** The user said to stop asking. */
  approved: boolean
  /** Listeners for install progress, one per waiting call. */
  progress: Set<(message: string) => void>
}

type Result = AgentToolResult<Details>
type OnUpdate = ((result: Result) => void) | undefined

export async function show(
  host: Host,
  input: ShowInput,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdate,
  ctx: ExtensionContext,
): Promise<Result> {
  const wanted = wantedFrom(input, ctx.cwd)
  await approve(host, wanted, wanted.spec.url, signal, ctx)
  const { views } = host
  const view = views.create(wanted)
  const report = (progress?: string) => onUpdate?.({ content: [], details: { view: view.id, progress } })
  report()
  try {
    return await views.using(view, async () => {
      host.progress.add(report)
      try {
        await views.run(view, signal)
      } catch (error) {
        view.status = 'failed'
        view.failure = (error as Error).message
        throw error
      } finally {
        host.progress.delete(report)
      }
      report()
      const outcome = await views.settle(view, SETTLE_MS, signal)
      return answer(host, view, outcome, input.look === true, signal, ctx, 'Shown')
    })
  } catch (error) {
    views.forget(view)
    throw error
  }
}

export async function update(
  host: Host,
  input: Static<typeof updateParameters>,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<Result> {
  const { views } = host
  const view = views.get(input.view.trim())
  if (view === undefined) {
    throw new Error(`There is no view "${input.view}" in this session. Call ${SHOW} instead.`)
  }
  const chart = input.option !== undefined || input.append !== undefined
  const page = input.url !== undefined || input.reload === true
  if (!chart && !page) {
    throw new Error('Nothing to update. Pass option or append for a chart, or url or reload for a page.')
  }
  if (chart && view.kind !== 'chart') {
    throw new Error(`option and append only work on charts, and this view is ${KIND_NAMES[view.kind]}.`)
  }
  if (page && !isPage(view.kind)) {
    throw new Error(`url and reload only work on pages, and this view is ${KIND_NAMES[view.kind]}.`)
  }
  rejectFunctionText(input.option, 'option', `call ${SHOW} again with JavaScript`)
  rejectFunctionText(input.append, 'append', `call ${SHOW} again with JavaScript`)
  let url: string | undefined
  if (input.url !== undefined) {
    const wanted = wantedFrom({ url: input.url }, ctx.cwd)
    url = wanted.spec.url
    await approve(host, wanted, url, signal, ctx)
  }
  return views.using(view, async () => {
    await views.run(view, signal)
    await views.settle(view, SETTLE_MS, signal)
    if (signal?.aborted) {
      throw new Error('Cancelled.')
    }
    const before = view.errorCount
    const updates = view.updates.length
    view.settled = false
    if (input.option !== undefined) {
      views.updateChart(view, input.option as Record<string, unknown>)
    }
    if (input.append !== undefined) {
      views.updateChart(view, { appendData: input.append })
    }
    if (url !== undefined) {
      views.input(view, { op: 'navigate', url })
      // An HTML document becomes a page here, or it would come back when the view runs again.
      const { zoom } = view.spec
      view.kind = 'page'
      view.spec = { url, ...(zoom === undefined ? {} : { zoom }) }
      view.caption = undefined
    } else if (input.reload === true) {
      views.input(view, { op: 'reload' })
    }
    const outcome = await views.settle(view, SETTLE_MS, signal)
    if (outcome.failed !== undefined) {
      views.undoUpdates(view, updates)
    }
    const fresh = view.errorCount - before
    return answer(
      host,
      view,
      { ...outcome, errors: fresh > 0 ? outcome.errors.slice(-fresh) : [] },
      input.look === true,
      signal,
      ctx,
      'Updated',
    )
  })
}

async function approve(
  host: Host,
  wanted: Wanted,
  url: string | undefined,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
): Promise<void> {
  const ask = host.confirm === 'always' || (host.confirm === 'remote' && url !== undefined && isRemote(url))
  if (!ask || host.approved) {
    return
  }
  if (!ctx.hasUI) {
    throw new Error('Showing this needs the user\'s approval (the "confirm" setting), and nobody is here to give it.')
  }
  const what = printable(url ?? wanted.title ?? KIND_NAMES[wanted.kind])
  const choice = await ctx.ui.select(
    `Show ${KIND_NAMES[wanted.kind].toLowerCase()}: ${what}?`,
    ['Show', 'Show, and stop asking this session', "Don't show"],
    { signal },
  )
  if (signal?.aborted) {
    throw new Error('Cancelled.')
  }
  if (choice === undefined || choice === "Don't show") {
    throw new Error('The user chose not to show this.')
  }
  // Parallel calls ask at the same time, so a plain "Show" must not undo another call's answer.
  if (choice !== 'Show') {
    host.approved = true
  }
}

async function answer(
  host: Host,
  view: View,
  outcome: Outcome,
  look: boolean,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  verb: string,
): Promise<Result> {
  const { views } = host
  const kind = KIND_NAMES[view.kind]
  if (outcome.failed !== undefined) {
    const errors = outcome.errors.filter(error => error !== outcome.failed)
    throw new Error([`Couldn't show the ${kind}: ${outcome.failed}`, ...errors.map(error => `- ${error}`)].join('\n'))
  }
  const inTerminal = ctx.mode === 'tui'
  const lines: string[] = []
  if (!outcome.settled) {
    lines.push(`${kind} is still loading (view ${view.id}). It will appear when it's ready.`)
  } else if (inTerminal && host.canDraw()) {
    lines.push(
      `${verb} inline (view ${view.id}). The user can open it full screen${keepsOwnSize(view.kind) ? '' : ' to interact with it'}.`,
    )
  } else if (inTerminal) {
    lines.push(`Rendered (view ${view.id}). This terminal can't show live views, so the user sees a still picture at most.`)
  } else {
    lines.push(`Rendered (view ${view.id}). There is no terminal to show it in.`)
  }
  if (view.kind === 'page' && view.page.title !== undefined) {
    // An unreachable address still loads: as an error page, with a title that says so.
    lines.push(`Page title: ${view.page.title}`)
  }
  if (outcome.errors.length > 0) {
    lines.push('Errors reported while rendering:', ...outcome.errors.map(error => `- ${error}`))
  }
  if (views.engine?.ok === false) {
    lines.push(`The browser engine isn't available, so only images work: ${views.engine.message ?? ''}`)
  }
  const details: Details = { view: view.id, cells: view.cells.inline }
  const content: Result['content'] = []
  if (look || !inTerminal) {
    const png = await views.snapshot(view, LOOK_WIDTH, LOOK_MS, signal)
    const file = png === undefined ? undefined : await save(host, view, png)
    if (file === undefined || png === undefined) {
      lines.push("Couldn't capture a picture of it yet.")
    } else {
      if (!inTerminal) {
        lines.push(`Saved as ${file}`)
      }
      if (look && inTerminal) {
        details.look = file
      } else if (look) {
        content.push({ type: 'image', data: png, mimeType: 'image/png' })
      }
    }
  }
  return { content: [{ type: 'text', text: lines.join('\n') }, ...content], details }
}

let looks = 0

async function save(host: Host, view: View, png: string): Promise<string> {
  const directory = join(host.cacheDirectory, 'looks')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, `${view.id}-${Date.now().toString(36)}-${++looks}.png`)
  await writeFile(file, png, { encoding: 'base64', mode: 0o600 })
  return file
}

type Message = { role: string; toolName?: string; content?: unknown; details?: unknown }

/** Adds the PNGs asked for with `look` to the messages the model is about to read. Returns whether it changed anything. */
export async function attachLooks(messages: Message[]): Promise<boolean> {
  let changed = false
  for (const message of messages) {
    const look = (message.details as Details | undefined)?.look
    if (
      message.role !== 'toolResult' ||
      (message.toolName !== SHOW && message.toolName !== UPDATE) ||
      look === undefined ||
      !Array.isArray(message.content)
    ) {
      continue
    }
    const data = await readFile(look, 'base64').catch(() => undefined)
    message.content = [
      ...message.content,
      data === undefined
        ? { type: 'text', text: '(The picture is no longer available.)' }
        : { type: 'image', data, mimeType: 'image/png' },
    ]
    changed = true
  }
  return changed
}
