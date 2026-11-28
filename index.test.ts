import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { startCore } from '@kothar/core/main'
import type { Adapter, ClientMessage, CoreMessage, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import home from '../home/index.ts'
import { ago, applyEdits, createArtifactsExtension, diffLines, INSTRUCTIONS, MAX_CONTENT_BYTES, openerFor, slugOf, toolDescription } from './index.ts'
import { until as waitUntil } from '@kothar/core/test-wait'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const until = (check: () => boolean) => waitUntil(check, { tries: 600 })

async function start() {
  const garage = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-av-')))
  const sessions: { options: SessionOptions; prompt?: string }[] = []
  const held: Adapter = {
    id: 'held',
    kotharMcp: true,
    detect: async () => ({ installed: true, signedIn: true }),
    start(_machine, options, emit) {
      const session: (typeof sessions)[number] = { options }
      sessions.push(session)
      return {
        prompt(text) {
          session.prompt = text
          emit({ type: 'turn.started' })
        },
        interrupt: () => emit({ type: 'turn.completed', error: 'Interrupted' }),
        respond() {},
        close() {},
      }
    },
  }
  const env = { KOTHAR_ENGINE: 'held', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const kothar = await startCore({ env, adapters: [held], extensions: [home, createArtifactsExtension()], machine: sandboxingMachine })
  cleanups.push(async () => {
    await kothar.close(true)
    rmSync(garage, { recursive: true, force: true })
  })
  const { core } = kothar
  const messages: CoreMessage[] = []
  core.onMessage((m) => messages.push(m))
  const handle = (message: ClientMessage) => core.handle(message, (m) => messages.push(m))
  const create = (name: string) => {
    handle({ type: 'chat.create', name })
    return core.chats().findLast((c) => c.name === name)!.id
  }
  const tool = async (chatId: string, name: string, args: object = {}) => {
    handle({ type: 'chat.send', chatId, text: 'Go' })
    const options = sessions.at(-1)!.options
    const response = await fetch(`http://127.0.0.1:${kothar.port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.kotharMcp!.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const result = JSON.parse(await response.text()).result
    handle({ type: 'chat.interrupt', chatId })
    return { isError: result.isError === true, text: result.content[0].text as string, instructions: options.instructions }
  }
  const views = (chatId: string) => messages.filter((m) => m.type === 'extension.panel' && m.chatId === chatId)
  const panel = async (chatId: string, action?: { name: string; value?: unknown }, id = 'artifacts'): Promise<ExtensionView> => {
    const seen = views(chatId).length
    const where = { chatId, extension: 'artifacts', panel: id }
    handle(action ? ({ type: 'extension.panel.action', ...where, action } as ClientMessage) : { type: 'extension.panel.get', ...where })
    await until(() => views(chatId).length > seen)
    const shown = views(chatId).at(-1)
    if (shown?.type !== 'extension.panel' || !shown.view) throw new Error(shown?.type === 'extension.panel' ? shown.error : 'no view')
    return shown.view
  }
  const library = (chatId: string, action?: { name: string; value?: unknown }) => panel(chatId, action, 'library')
  return { core, garage, sessions, handle, create, tool, panel, library, messages }
}

// Every node of a view, depth first.
function nodes(view: ExtensionView): ExtensionView[] {
  const children =
    view.type === 'stack' || view.type === 'row' || view.type === 'card' ? view.children : view.type === 'split' ? [view.side, view.main] : []
  return [view, ...children.flatMap(nodes)]
}
const nodeOf = <T extends ExtensionView['type']>(view: ExtensionView, type: T) =>
  nodes(view).find((n): n is Extract<ExtensionView, { type: T }> => n.type === type)


const menus = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'menu' ? [n] : []))
const menuLabels = (view: ExtensionView) => menus(view).map((m) => m.items.flatMap((i) => ('label' in i ? [i.label] : [])))
const listed = (view: ExtensionView) => nodeOf(view, 'list')!.items.map((i) => i.label)
const buttons = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'button' ? [n] : []))
const button = (view: ExtensionView, label: string) => buttons(view).find((b) => b.label === label)
const texts = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'text' || n.type === 'heading' || n.type === 'empty' ? [n.text] : []))

const PAGE = '<!doctype html><title>Chart</title><svg><rect width="4" height="4"/></svg>'
const COMPONENT = "import { useState } from 'react'\nexport default function App() {\n  const [n, setN] = useState(0)\n  return <button onClick={() => setN(n + 1)}>{n}</button>\n}\n"

it('makes, updates, lists and reads artifacts of every type as plain files in the space', async () => {
  const { garage, create, tool, sessions } = await start()
  const app = create('App')
  const made = await tool(app, 'create_artifact', { title: 'Counter', type: 'react', content: COMPONENT, description: 'Counts clicks' })
  expect(made.isError).toBe(false)
  const dir = join(garage, 'chats', app, 'artifacts', 'counter')
  expect(readFileSync(join(dir, 'v1.jsx'), 'utf8')).toBe(COMPONENT)
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'))).toMatchObject({
    title: 'Counter',
    type: 'react',
    description: 'Counts clicks',
    versions: [{ n: 1, chatId: app }],
  })
  expect(JSON.parse(made.text)).toMatchObject({ name: 'counter', type: 'react', version: 1, path: join(dir, 'v1.jsx') })

  // Each type keeps its own file extension; a code file its language's.
  await tool(app, 'create_artifact', { title: 'Fib', type: 'code', language: 'Python', content: 'print(1)\n' })
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# Plan' })
  await tool(app, 'create_artifact', { title: 'Flow', type: 'mermaid', content: 'graph TD\n  A --> B' })
  await tool(app, 'create_artifact', { title: 'Logo', type: 'svg', content: '<svg/>' })
  await tool(app, 'create_artifact', { title: 'Page', type: 'html', content: PAGE })
  const root = join(garage, 'chats', app, 'artifacts')
  for (const file of ['fib/v1.py', 'plan/v1.md', 'flow/v1.mmd', 'logo/v1.svg', 'page/v1.html']) expect(existsSync(join(root, file))).toBe(true)
  expect(JSON.parse(readFileSync(join(root, 'fib', 'artifact.json'), 'utf8'))).toMatchObject({ type: 'code', language: 'python' })

  // Small changes as edits; the old version stays.
  const edited = await tool(app, 'update_artifact', {
    artifact: 'counter',
    edits: [{ old: 'useState(0)', new: 'useState(10)' }],
    change: 'Start at ten',
  })
  expect(JSON.parse(edited.text)).toMatchObject({ name: 'counter', version: 2 })
  expect(readFileSync(join(dir, 'v1.jsx'), 'utf8')).toBe(COMPONENT)
  expect(readFileSync(join(dir, 'v2.jsx'), 'utf8')).toContain('useState(10)')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).versions[1]).toMatchObject({ n: 2, change: 'Start at ten' })
  // Or whole; but not both, and not the same again.
  expect((await tool(app, 'update_artifact', { artifact: 'counter', content: 'x', edits: [] })).text).toContain('either content or edits')
  expect((await tool(app, 'update_artifact', { artifact: 'counter', content: readFileSync(join(dir, 'v2.jsx'), 'utf8') })).text).toContain('nothing to save')
  expect((await tool(app, 'update_artifact', { artifact: 'counter', edits: [{ old: 'nope', new: 'x' }] })).text).toContain('isn’t in the artifact')

  const list = JSON.parse((await tool(app, 'list_artifacts')).text) as { name: string; type: string; version: number }[]
  expect(list.map((a) => `${a.name}:${a.type}:${a.version}`).sort()).toEqual([
    'counter:react:2',
    'fib:code:1',
    'flow:mermaid:1',
    'logo:svg:1',
    'page:html:1',
    'plan:markdown:1',
  ])
  expect((await tool(app, 'read_artifact', { artifact: 'Counter' })).text).toMatch(/^Counter \(counter, react\), v2 of 2\n\n[\s\S]*useState\(10\)/)
  expect((await tool(app, 'read_artifact', { artifact: 'fib' })).text).toContain('(fib, code, python)')
  expect((await tool(app, 'read_artifact', { artifact: 'counter', version: 9 })).isError).toBe(true)

  // A worker shares its space's artifacts.
  const spawned = await tool(app, 'spawn_worker', { task: 'Look' })
  await until(() => sessions.at(-1)!.prompt === 'Look')
  const worker = JSON.parse(spawned.text).chatId as string
  expect((await tool(worker, 'update_artifact', { artifact: 'plan', content: '# Plan v2' })).isError).toBe(false)
  expect(JSON.parse(readFileSync(join(root, 'plan', 'artifact.json'), 'utf8')).versions[1].chatId).toBe(worker)

  // Another space doesn't see them; Home keeps none.
  expect(JSON.parse((await tool(create('Other'), 'list_artifacts')).text)).toEqual([])
  expect((await tool('main', 'create_artifact', { title: 'X', type: 'html', content: '<p/>' })).text).toContain('make it in a space')
})

it('refuses an artifact without a title or content, of an unknown type, or too big', async () => {
  const { create, tool } = await start()
  const app = create('App')
  expect((await tool(app, 'create_artifact', { title: '!!!', type: 'html', content: ' ' })).isError).toBe(true)
  expect((await tool(app, 'create_artifact', { title: 'X', type: 'pdf', content: 'x' })).isError).toBe(true)
  expect((await tool(app, 'create_artifact', { title: 'Big', type: 'html', content: 'x'.repeat(MAX_CONTENT_BYTES + 1) })).text).toContain('at most')
  // A title of punctuation still gets a folder.
  expect(JSON.parse((await tool(app, 'create_artifact', { title: '!!!', type: 'html', content: '<p/>' })).text).name).toBe('artifact')
})

it('tells agents to make one only when asked, and only chats in a space with the tools', async () => {
  const { create, tool } = await start()
  const made = await tool(create('App'), 'list_artifacts')
  expect(made.instructions).toContain(INSTRUCTIONS.asked)
  expect(made.instructions).not.toContain('rather than pasting it into your reply')
  // Home gets no artifact instructions; What you can use only names the tools it's offered.
  const home = (await tool('main', 'list_artifacts')).instructions
  expect(home).not.toContain(INSTRUCTIONS.asked)
  expect(home.split('\n').filter((line) => line.includes('create_artifact')).every((line) => line.startsWith('- Artifacts ('))).toBe(true)
})

it('says only when asked in its tool descriptions, and no longer pushes long content into artifacts', () => {
  const tools = createArtifactsExtension().tools!
  const description = (name: string) => tools.find((t) => t.name === name)!.description
  expect(description('create_artifact')).toBe(toolDescription.create)
  expect(description('create_artifact')).toContain('only when the user asks')
  expect(description('create_artifact')).toContain('code for a coding task in files')
  expect(description('create_artifact')).not.toContain('15 lines')
  expect(description('update_artifact')).toContain('only when the user asks')
})

it('has a Make artifacts setting, Only when asked by default, and When useful brings back the old instructions', async () => {
  const setting = createArtifactsExtension().settings?.find((s) => s.key === 'make')
  expect(setting).toMatchObject({ label: 'Make artifacts', type: 'select', default: 'asked' })
  expect(setting?.type === 'select' && setting.options.map((o) => o.label)).toEqual(['Only when asked', 'When useful'])

  const { create, tool, handle, garage } = await start()
  const app = create('App')
  handle({ type: 'extension.setValue', extensionId: 'artifacts', key: 'make', value: 'useful' })
  const useful = (await tool(app, 'list_artifacts')).instructions
  expect(useful).toContain(INSTRUCTIONS.useful)
  expect(useful).not.toContain(INSTRUCTIONS.asked)
  // Saved, so it lasts past a restart.
  await until(() => existsSync(join(garage, 'settings.json')) && readFileSync(join(garage, 'settings.json'), 'utf8').includes('"useful"'))
  handle({ type: 'extension.setValue', extensionId: 'artifacts', key: 'make', value: 'asked' })
  expect((await tool(app, 'list_artifacts')).instructions).toContain(INSTRUCTIONS.asked)
})

it('puts a card in the chat that opens the artifact, and slides the panel in beside the chat', async () => {
  const { create, tool, messages } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'One', type: 'html', content: '<p>1</p>', description: 'The first' })
  await tool(app, 'update_artifact', { artifact: 'one', content: '<p>1b</p>', change: 'Bolder' })
  const notes = messages.flatMap((m) => (m.type === 'chat.entry' && m.chatId === app && m.entry.type === 'extension.note' ? [m.entry] : []))
  expect(notes).toEqual([
    expect.objectContaining({
      text: 'The first',
      panel: 'artifacts',
      action: { name: 'open', value: { space: app, slug: 'one', version: 1 } },
      card: { title: 'One', badge: 'HTML', detail: 'v1' },
    }),
    expect.objectContaining({ text: 'Bolder', card: { title: 'One', badge: 'HTML', detail: 'v2' } }),
  ])
  expect(messages.filter((m) => m.type === 'extension.panel.show')).toContainEqual({
    type: 'extension.panel.show',
    chatId: app,
    extension: 'artifacts',
    panel: 'artifacts',
    placement: 'dock',
  })
})

it('docks beside the chat in spaces, and has a library popup with a launcher and keys in every chat', async () => {
  const { create, handle, messages } = await start()
  const app = create('App')
  const panelsOf = (chatId: string) => {
    handle({ type: 'context.get', chatId })
    const shown = messages.findLast((m) => m.type === 'chat.extensions' && m.chatId === chatId)
    return shown?.type === 'chat.extensions' ? shown.panels : []
  }
  const ours = (chatId: string) => panelsOf(chatId).filter((p) => p.extension === 'artifacts')
  const library = { extension: 'artifacts', id: 'library', title: 'Artifacts', icon: 'layers', placement: 'popup', shortcut: 'Mod+Shift+A', launcher: true }
  // The launcher opens the library, not the dock.
  // The dock isn't a tab: the right sidebar lists the space's artifacts instead ('list'), each opening in the library.
  expect(ours(app)).toEqual([
    { extension: 'artifacts', id: 'artifacts', title: 'Artifacts', icon: 'layers', placement: 'dock', tab: false },
    { extension: 'artifacts', id: 'list', title: 'Artifacts', icon: 'layers' },
    library,
  ])
  // Home keeps none, but the library opens there too.
  expect(ours('main')).toEqual([library])
})

it("lists the space's artifacts in the sidebar tab one line each, never drawn there, and a row opens it in the library", async () => {
  const { create, tool, panel, library } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# A long document\n\nWith a lot of text.' })
  await tool(app, 'create_artifact', { title: 'Page', type: 'html', content: PAGE })
  // The library was left searching for something else.
  await library(app, { name: 'search', value: 'nothing like it' })
  const tab = await panel(app, undefined, 'list')
  const rows = nodeOf(tab, 'list')!.items
  expect(rows.map((r) => r.label)).toEqual(['Page', 'Plan'])
  expect(rows[1]).toMatchObject({ detail: "Document · v1", popup: 'library', action: { name: 'open', value: { space: app, slug: 'plan' } } })
  // Nothing of an artifact itself is drawn in the tab.
  expect(nodes(tab).some((n) => n.type === 'markdown' || n.type === 'html')).toBe(false)
  await panel(app, rows[1]!.action, 'list')
  const opened = await library(app)
  expect(nodes(opened)).toContainEqual({ type: 'markdown', text: '# A long document\n\nWith a lot of text.' })
})

it('previews each type as it should look, sandboxed and offline', async () => {
  const { create, tool, panel } = await start()
  const app = create('App')
  const previewOf = async (args: object) => {
    const made = JSON.parse((await tool(app, 'create_artifact', args)).text) as { name: string }
    return nodes(await panel(app, { name: 'open', value: { space: app, slug: made.name } })).at(-1)!
  }
  expect(await previewOf({ title: 'Page', type: 'html', content: PAGE })).toMatchObject({ type: 'html', html: PAGE, web: false })
  const react = await previewOf({ title: 'App', type: 'react', content: COMPONENT })
  expect(react).toMatchObject({ type: 'html', libraries: ['tailwind', 'react'] })
  expect(react.type === 'html' && react.html).toContain(`<script type="text/jsx">\n${COMPONENT}`)
  // A component can't end its own script early.
  const sneaky = await previewOf({ title: 'Sneaky', type: 'react', content: 'const a = "</script><script>alert(1)</script>"' })
  expect(sneaky.type === 'html' && sneaky.html.match(/<\/script>/g)).toHaveLength(1)
  const flow = await previewOf({ title: 'Flow', type: 'mermaid', content: 'graph TD\n  A["<b>"] --> B' })
  expect(flow).toMatchObject({ type: 'html', theme: true, libraries: ['mermaid'] })
  expect(flow.type === 'html' && flow.html).toContain('<pre class="mermaid">graph TD\n  A["&lt;b&gt;"] --&gt; B</pre>')
  expect(await previewOf({ title: 'Doc', type: 'markdown', content: '# Hi' })).toEqual({ type: 'markdown', text: '# Hi' })
  expect(await previewOf({ title: 'Fib', type: 'code', language: 'python', content: 'print(1)' })).toMatchObject({
    type: 'code',
    language: 'python',
    lineNumbers: true,
  })
  expect(await previewOf({ title: 'Logo', type: 'svg', content: '<svg/>' })).toMatchObject({ type: 'html' })
})

it('steps through versions, shows the code and what changed, restores one, and renames and deletes', async () => {
  const { garage, create, tool, panel, handle, messages } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Mock', type: 'html', content: '<p>one</p>\n<p>same</p>' })
  await tool(app, 'update_artifact', { artifact: 'mock', content: '<p>two</p>\n<p>same</p>', change: 'Second' })

  let view = await panel(app)
  expect(texts(view)).toContain('v2 of 2')
  expect(button(view, '›')!.disabled).toBe(true)
  expect(nodeOf(view, 'html')).toMatchObject({ html: '<p>two</p>\n<p>same</p>', label: 'Mock', errors: `error:${app}/mock@2` })
  expect(nodeOf(view, 'copy')).toMatchObject({ label: 'Copy', text: '<p>two</p>\n<p>same</p>' })
  expect(nodeOf(view, 'download')).toMatchObject({ filename: 'mock-v2.html', mimeType: 'text/html' })
  expect(buttons(view).map((b) => b.label)).toEqual(['‹', '‹', '›'])
  expect(nodeOf(view, 'segmented')).toMatchObject({
    label: 'Show',
    value: 'preview',
    action: 'tab',
    options: [{ value: 'preview', label: 'Preview' }, { value: 'code', label: 'Code' }, { value: 'changes', label: 'Changes' }],
  })
  // The rarer actions are in ⋯; the dock is beside the chat already.
  expect(menuLabels(view)).toEqual([['Open in browser', 'Rename', 'Delete']])

  view = await panel(app, { name: 'tab', value: 'changes' })
  expect(texts(view)).toContain('v1 → v2: 1 added, 1 removed')
  expect(nodeOf(view, 'code')).toMatchObject({ language: 'diff', text: '@@ -1,2 +1,2 @@\n-<p>one</p>\n+<p>two</p>\n <p>same</p>' })
  view = await panel(app, { name: 'tab', value: 'code' })
  expect(nodeOf(view, 'code')).toMatchObject({ language: 'html', lineNumbers: true, text: '<p>two</p>\n<p>same</p>' })

  // Back a version: no Changes before v1, and a way to restore it.
  await panel(app, { name: 'tab', value: 'preview' })
  view = await panel(app, { name: 'version', value: 1 })
  expect(texts(view)).toContain('v1 of 2')
  expect(texts(view)).toContain('An earlier version')
  expect(button(view, 'Changes')).toBeUndefined()
  expect(nodeOf(view, 'html')!.html).toBe('<p>one</p>\n<p>same</p>')
  view = await panel(app, { name: 'restore', value: 1 })
  expect(texts(view)).toContain('v3 of 3')
  const dir = join(garage, 'chats', app, 'artifacts', 'mock')
  expect(readFileSync(join(dir, 'v3.html'), 'utf8')).toBe('<p>one</p>\n<p>same</p>')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).versions[2]).toMatchObject({ n: 3, restored: 1 })

  // The space's switch lets its pages load from the web; the list shows it.
  handle({ type: 'extension.space.set', chatId: app, extension: 'artifacts', key: 'web', value: true })
  const web = nodeOf(await panel(app, { name: 'list', value: true }), 'switch')!
  expect(web).toMatchObject({ setting: 'web', label: 'Load files from the internet', value: true })
  expect(web.hint).toContain('can’t fetch data')
  await panel(app, { name: 'list', value: false })
  expect(nodeOf(await panel(app), 'html')!.web).toBe(true)

  view = await panel(app, { name: 'renaming', value: true })
  expect(nodeOf(view, 'form')!.fields[0]).toMatchObject({ name: 'title', value: 'Mock' })
  view = await panel(app, { name: 'rename', value: { title: 'Final mock' } })
  expect(nodeOf(view, 'heading')!.text).toBe('Final mock')
  expect(nodeOf(view, 'form')).toBeUndefined()
  // A refused action shows its error, and the panel stays as it was.
  expect(nodeOf(await panel(app, { name: 'rename', value: { title: ' ' } }), 'heading')!.text).toBe('Final mock')
  expect(JSON.stringify(messages)).toContain('An artifact needs a title')

  view = await panel(app, { name: 'delete', value: `${app}/mock` })
  expect(existsSync(dir)).toBe(false)
  expect(nodeOf(view, 'list')!.empty).toContain('No artifacts in this space yet')
})

it('lists and searches only this space’s artifacts beside the chat, a worker’s too', async () => {
  const { create, tool, panel, sessions } = await start()
  const app = create('App')
  const other = create('Other')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p/>' })
  await tool(app, 'create_artifact', { title: 'Notes', type: 'markdown', content: '# x' })
  await tool(other, 'create_artifact', { title: 'Other chart', type: 'svg', content: '<svg/>' })

  let view = await panel(app, { name: 'list', value: true })
  expect(listed(view)).toEqual(['Notes', 'Sales chart'])
  expect(buttons(view).map((b) => b.label)).toEqual(['Back'])
  view = await panel(app, { name: 'search', value: 'chart' })
  expect(listed(view)).toEqual(['Sales chart'])
  view = await panel(app, { name: 'search', value: 'nothing like it' })
  expect(nodeOf(view, 'list')!.empty).toBe('Nothing matches.')

  // A worker's dock shows its space's.
  const spawned = await tool(app, 'spawn_worker', { task: 'Look' })
  await until(() => sessions.at(-1)!.prompt === 'Look')
  const worker = JSON.parse(spawned.text).chatId as string
  expect(listed(await panel(worker, { name: 'list', value: true }))).toEqual(['Notes', 'Sales chart'])

  // A space without any says so, once its list has drawn, and points to the library.
  const empty = create('Empty')
  view = await panel(empty)
  expect(nodeOf(view, 'list')!.empty).toContain('No artifacts in this space yet')
  expect(nodeOf(view, 'heading')).toMatchObject({ text: 'This space', hint: expect.stringContaining('library') })
})

it('keeps a library of every space’s artifacts in a popup, filtered by space and searched, that opens one beside the chat', async () => {
  const { create, tool, library, panel, messages } = await start()
  const app = create('App')
  const other = create('Other')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p/>' })
  await tool(other, 'create_artifact', { title: 'Other chart', type: 'svg', content: '<svg/>' })

  // Two columns: every space's, the newest first and open, with their space's name.
  let view = await library(app)
  expect(view.type).toBe('split')
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
  expect(nodeOf(view, 'list')!.items[0]).toMatchObject({ detail: expect.stringMatching(/^Other · /), selected: true })
  expect(nodeOf(view, 'list')!.items[0]!.badges).toBeUndefined()
  expect(nodeOf(view, 'search')).toMatchObject({ autofocus: true, submit: 'go' })
  expect(texts(view)).toContain('All spaces')
  // The space filter: All, then each space (Home keeps none, so isn't one).
  expect(menuLabels(view)[0]).toEqual(['All spaces', 'App', 'Other'])

  view = await library(app, { name: 'space', value: app })
  expect(listed(view)).toEqual(['Sales chart'])
  expect(nodeOf(view, 'list')!.items[0]!.detail).not.toContain('App')
  expect(texts(view)).toContain('App')
  view = await library(app, { name: 'space', value: null })
  view = await library(app, { name: 'search', value: 'sales' })
  expect(listed(view)).toEqual(['Sales chart'])
  view = await library(app, { name: 'go', value: 'sales' })
  expect(texts(view)).toContain('Sales chart')
  view = await library(app, { name: 'search', value: '' })

  // Clicking one opens it in the popup, with Open beside chat first among its rarer actions.
  view = await library(app, { name: 'open', value: { space: other, slug: 'other-chart' } })
  expect(texts(view)).toContain('Other chart')
  expect(menuLabels(view).at(-1)).toEqual(['Open beside chat', 'Open in browser', 'Rename', 'Delete'])
  expect(nodeOf(view, 'html')).toBeDefined()

  // Open beside chat: the popup closes, and the dock opens to it beside this chat, though it's another space's.
  await library(app, { name: 'beside', value: { space: other, slug: 'other-chart' } })
  expect(messages).toContainEqual({ type: 'extension.panel.close', chatId: app, extension: 'artifacts', panel: 'library', placement: 'popup' })
  expect(messages.findLast((m) => m.type === 'extension.panel.show')).toEqual({
    type: 'extension.panel.show',
    chatId: app,
    extension: 'artifacts',
    panel: 'artifacts',
    placement: 'dock',
  })
  expect(texts(await panel(app))).toContain('Other chart')

  // In Home: the library, but nothing opens beside it.
  view = await library('main')
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
  expect(menuLabels(view).at(-1)).not.toContain('Open beside chat')
  await library('main', { name: 'beside', value: { space: other, slug: 'other-chart' } })
  expect(JSON.stringify(messages)).toContain('Artifacts open beside a chat in a space')

  // Deleting one in the library closes it wherever it's open.
  view = await library(app, { name: 'delete', value: `${other}/other-chart` })
  expect(listed(view)).toEqual(['Sales chart'])
  expect(texts(await panel(app))).toContain('Sales chart')
  await library(app, { name: 'open', value: { space: other, slug: 'gone' } })
  expect(JSON.stringify(messages)).toContain('That artifact is gone')
})

it('says the library is empty only when no space has any', async () => {
  const { library } = await start()
  const view = await library('main')
  expect(nodeOf(view, 'list')!.empty).toBe('No artifacts yet.')
  expect(texts(view).join(' ')).toContain('Ask an agent in a space')
})

it('shows a page’s error and sends it to the agent that made that version to fix', async () => {
  const { create, tool, panel, sessions, messages } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Widget', type: 'html', content: '<script>chart.render()</script>' })
  let view = await panel(app)
  const errors = nodeOf(view, 'html')!.errors!
  view = await panel(app, { name: errors, value: 'ReferenceError: chart is not defined' })
  const card = nodeOf(view, 'card')!
  expect(card.title).toBe('This page hit an error')
  expect(nodeOf(card, 'code')!.text).toBe('ReferenceError: chart is not defined')
  const prompts = sessions.length
  view = await panel(app, { name: 'fix', value: 1 })
  expect(nodeOf(view, 'card')!.title).toBe('Sent to the agent to fix')
  expect(button(view, 'Fix')).toBeUndefined()
  const sent = messages.flatMap((m) => (m.type === 'chat.entry' && m.chatId === app && m.entry.type === 'user.message' ? [m.entry.text] : []))
  expect(sent.at(-1)).toContain('The artifact “Widget” (widget, v1) hits this error in Kothar’s preview:\n\n```\nReferenceError: chart is not defined\n```')
  await until(() => sessions.length > prompts)
  view = await panel(app, { name: 'dismiss', value: 1 })
  expect(nodeOf(view, 'card')).toBeUndefined()
})

it('reads artifacts made before types as HTML pages', async () => {
  const { garage, create, tool } = await start()
  const app = create('App')
  const dir = join(garage, 'chats', app, 'artifacts', 'old-chart')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'v1.html'), '<p>old</p>')
  writeFileSync(join(dir, 'artifact.json'), JSON.stringify({ title: 'Old chart', kind: 'chart', description: '', createdAt: '2026-01-01T00:00:00.000Z', versions: [{ n: 1, at: '2026-01-01T00:00:00.000Z' }] }))
  expect(JSON.parse((await tool(app, 'list_artifacts')).text)).toEqual([expect.objectContaining({ name: 'old-chart', type: 'html', version: 1 })])
  await tool(app, 'update_artifact', { artifact: 'old-chart', content: '<p>new</p>' })
  expect(readFileSync(join(dir, 'v2.html'), 'utf8')).toBe('<p>new</p>')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'))).toMatchObject({ type: 'html' })
})

it('applies edits only where the old text is found exactly once', () => {
  expect(applyEdits('a b c', [{ old: 'b', new: 'B' }, { old: 'c', new: '' }])).toBe('a B ')
  expect(() => applyEdits('a a', [{ old: 'a', new: 'b' }])).toThrow('more than once')
  expect(() => applyEdits('a', [{ old: 'z', new: 'b' }])).toThrow('isn’t in the artifact')
  expect(() => applyEdits('a', [])).toThrow('list of { old, new }')
  expect(() => applyEdits('a', [{ old: '', new: 'b' }])).toThrow('needs its old text')
})

it('diffs versions as hunks with context, and says when they are too big to compare', () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const after = before.replace('line 2\n', 'line two\n').replace('line 17', 'line seventeen')
  const diff = diffLines(before, after)
  expect(diff).toMatchObject({ added: 2, removed: 2 })
  const text = 'text' in diff ? diff.text : ''
  expect(text.split('\n').filter((l) => l.startsWith('@@'))).toEqual(['@@ -1,6 +1,6 @@', '@@ -15,6 +15,6 @@'])
  expect(text).toContain('-line 2\n+line two\n line 3')
  expect(diffLines('same', 'same')).toEqual({ text: '', added: 0, removed: 0 })
  const many = (n: number) => Array.from({ length: 2500 }, (_, i) => `${n}:${i}`).join('\n')
  expect(diffLines(many(1), many(2))).toEqual({ tooBig: true })
})

it('opens a file with the platform’s own opener, and says how long ago briefly', () => {
  expect(openerFor('darwin', '/a/v1.html')).toEqual(['open', ['/a/v1.html']])
  expect(openerFor('linux', '/a/v1.html')).toEqual(['xdg-open', ['/a/v1.html']])
  expect(openerFor('win32', 'C:\\a\\v1.html')).toEqual(['cmd', ['/c', 'start', '', 'C:\\a\\v1.html']])
  expect(slugOf('Sales: Q3 (draft)')).toBe('sales-q3-draft')
  const now = Date.parse('2026-06-01T12:00:00Z')
  expect(ago('2026-06-01T11:59:30Z', now)).toBe('just now')
  expect(ago('2026-06-01T11:00:00Z', now)).toBe('1h ago')
  expect(ago('2026-05-30T12:00:00Z', now)).toBe('2d ago')
})
