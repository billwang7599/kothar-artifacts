import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyEdits, createArtifactsExtension, diffLines, INSTRUCTIONS, MAX_CONTENT_BYTES, openerFor, slugOf, toolDescription } from './index.ts'
import { button, buttons, listed, menuLabels, nodeOf, nodes, start, texts, until } from './test-core.ts'

const PAGE = '<!doctype html><title>Chart</title><svg><rect width="4" height="4"/></svg>'
const COMPONENT = "import { useState } from 'react'\nexport default function App() {\n  const [n, setN] = useState(0)\n  return <button onClick={() => setN(n + 1)}>{n}</button>\n}\n"

it('makes, updates, lists and reads artifacts of every type as plain files in the space', async () => {
  const { garage, create, tool, sessions } = await start()
  const app = create('App')
  const made = await tool(app, 'create_artifact', { title: 'Counter', type: 'react', content: COMPONENT, description: 'Counts clicks' })
  expect(made.isError).toBe(false)
  const dir = join(garage, 'chats', app, 'artifacts', 'counter')
  expect(readFileSync(join(dir, 'counter.jsx'), 'utf8')).toBe(COMPONENT)
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'))).toMatchObject({
    title: 'Counter',
    type: 'react',
    description: 'Counts clicks',
    versions: [{ n: 1, chatId: app }],
  })
  expect(JSON.parse(made.text)).toMatchObject({ name: 'counter', type: 'react', version: 1, path: join(dir, 'counter.jsx') })

  // Each type keeps its own file extension; a code file its language's.
  await tool(app, 'create_artifact', { title: 'Fib', type: 'code', language: 'Python', content: 'print(1)\n' })
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# Plan' })
  await tool(app, 'create_artifact', { title: 'Flow', type: 'mermaid', content: 'graph TD\n  A --> B' })
  await tool(app, 'create_artifact', { title: 'Logo', type: 'svg', content: '<svg/>' })
  await tool(app, 'create_artifact', { title: 'Page', type: 'html', content: PAGE })
  const root = join(garage, 'chats', app, 'artifacts')
  for (const file of ['fib/fib.py', 'plan/plan.md', 'flow/flow.mmd', 'logo/logo.svg', 'page/page.html']) expect(existsSync(join(root, file))).toBe(true)
  expect(JSON.parse(readFileSync(join(root, 'fib', 'artifact.json'), 'utf8'))).toMatchObject({ type: 'code', language: 'python' })

  // Small changes as edits; the old version stays.
  const edited = await tool(app, 'update_artifact', {
    artifact: 'counter',
    edits: [{ old: 'useState(0)', new: 'useState(10)' }],
    change: 'Start at ten',
  })
  expect(JSON.parse(edited.text)).toMatchObject({ name: 'counter', version: 2 })
  expect(readFileSync(join(dir, 'counter.v1.jsx'), 'utf8')).toBe(COMPONENT)
  expect(readFileSync(join(dir, 'counter.jsx'), 'utf8')).toContain('useState(10)')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).versions[1]).toMatchObject({ n: 2, change: 'Start at ten' })
  // Or whole; but not both, and not the same again.
  expect((await tool(app, 'update_artifact', { artifact: 'counter', content: 'x', edits: [] })).text).toContain('either content or edits')
  expect((await tool(app, 'update_artifact', { artifact: 'counter', content: readFileSync(join(dir, 'counter.jsx'), 'utf8') })).text).toContain('nothing to save')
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
  const spawned = await tool(app, 'spawn_subagent', { task: 'Look' })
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
  // An interactive page by default; another type only when it clearly fits better.
  expect(description('create_artifact')).toContain('html is the default')
  expect(description('create_artifact')).toContain('only when it clearly fits better')
  expect(description('create_artifact')).toContain('inline')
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

it('puts a card in the chat that opens the artifact in the library popup, and slides the panel in beside the chat', async () => {
  const { create, tool, messages, library } = await start()
  const app = create('App')
  const other = create('Other')
  await tool(app, 'create_artifact', { title: 'One', type: 'html', content: '<p>1</p>', description: 'The first' })
  await tool(app, 'update_artifact', { artifact: 'one', content: '<p>1b</p>', change: 'Bolder' })
  await tool(other, 'create_artifact', { title: 'Elsewhere', type: 'markdown', content: '# Hi' })
  const notes = messages.flatMap((m) => (m.type === 'chat.entry' && m.chatId === app && m.entry.type === 'extension.note' ? [m.entry] : []))
  expect(notes).toEqual([
    expect.objectContaining({
      text: 'The first',
      panel: 'library',
      action: { name: 'show', value: { space: app, slug: 'one', version: 1 } },
      card: {
        title: 'One',
        badge: 'HTML',
        detail: 'v1',
        // Expand opens the page popup; Open in browser only sends, to that popup's panel.
        buttons: [
          // Both open the artifact as it is now, not the card's version, so an older card never opens a stale page.
          { label: 'Expand', icon: 'maximize', panel: 'page', action: { name: 'expand', value: { space: app, slug: 'one' } }, keys: 'Mod+Shift+F' },
          { label: 'Open in browser', icon: 'external', panel: 'page', open: false, action: { name: 'browser', value: { space: app, slug: 'one' } } },
        ],
      },
    }),
    expect.objectContaining({
      text: 'Bolder',
      panel: 'library',
      action: { name: 'show', value: { space: app, slug: 'one', version: 2 } },
      card: expect.objectContaining({ title: 'One', badge: 'HTML', detail: 'v2' }),
    }),
  ])
  // A document isn't a page: its card has no buttons.
  const elsewhere = messages.findLast((m) => m.type === 'chat.entry' && m.chatId === other && m.entry.type === 'extension.note')
  expect(elsewhere?.type === 'chat.entry' && elsewhere.entry.type === 'extension.note' && elsewhere.entry.card).toEqual({ title: 'Elsewhere', badge: 'Document', detail: 'v1' })

  // Clicking the first card: the library shows that artifact at the card's version, picked, in its own space, even
  // when the library was left on another space with a search typed.
  await library(app, { name: 'space', value: other })
  await library(app, { name: 'search', value: 'elsewhere' })
  let view = await library(app, notes[0]!.action)
  expect(texts(view)).toContain('v1 of 2')
  expect(nodeOf(view, 'html')!.html).toBe('<p>1</p>')
  expect(view).toMatchObject({ type: 'split', open: true })
  expect(nodeOf(view, 'breadcrumb')!.items.at(-1)!.label).toBe('App')
  expect(nodeOf(view, 'list')!.items.find((i) => i.selected)?.label).toBe('One')
  // The newer card: the latest version.
  view = await library(app, notes[1]!.action)
  expect(texts(view)).toContain('v2 of 2')
  // From Home too, which has no space of its own.
  view = await library('main', notes[0]!.action)
  expect(texts(view)).toContain('v1 of 2')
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
  // A page expanded to fill the window: no launcher or keys, only Expand opens it.
  const page = { extension: 'artifacts', id: 'page', title: 'Artifact', icon: 'layers', placement: 'popup', size: 'full' }
  // One launcher, which opens the library; the dock isn't a tab, and no sidebar tab lists them.
  expect(ours(app)).toEqual([
    { extension: 'artifacts', id: 'artifacts', title: 'Artifacts', icon: 'layers', placement: 'dock', tab: false },
    library,
    page,
  ])
  // Home keeps none, but the library opens there too.
  expect(ours('main')).toEqual([library, page])
})

it('previews each type as it should look, sandboxed and offline', async () => {
  const { create, tool, panel } = await start()
  const app = create('App')
  const previewOf = async (args: object) => {
    const made = JSON.parse((await tool(app, 'create_artifact', args)).text) as { name: string }
    // The body sits after the header, the tabs row and the lines that come and go, before the ask box.
    const view = await panel(app, { name: 'open', value: { space: app, slug: made.name } })
    return view.type === 'stack' ? view.children[3]! : view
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

it('an artifact\'s header says each thing once: its whole title, no kind pill, a pager only with versions, ⋯ among the actions', async () => {
  const { create, tool, panel } = await start()
  const app = create('App')
  const title = 'Design philosophy for Kothar, a macOS desktop app for driving coding agents'
  await tool(app, 'create_artifact', { title, type: 'markdown', content: '# Report\n\nText.' })

  let view = await panel(app)
  // The title whole, as a heading (it wraps; nothing cuts it).
  expect(nodes(view).filter((n) => n.type === 'heading').map((n) => n.type === 'heading' && n.text)).toEqual([title])
  // The list's row already says it's a document.
  expect(nodes(view).some((n) => n.type === 'badge')).toBe(false)
  // One version: no pager, nothing in mono.
  expect(button(view, '‹')).toBeUndefined()
  expect(texts(view).some((t) => /^v\d+ of \d+$/.test(t))).toBe(false)
  // Actions sits in the row with Copy and Download, after them.
  const row = nodes(view).find((n) => n.type === 'row' && n.children.some((c) => c.type === 'download'))
  expect(row?.type === 'row' && row.children.map((c) => c.type)).toEqual(['copy', 'download', 'actions'])

  await tool(app, 'update_artifact', { artifact: title, content: '# Report\n\nMore.' })
  view = await panel(app)
  const pager = nodes(view).find((n) => n.type === 'text' && n.text === 'v2 of 2')
  expect(pager).toMatchObject({ small: true, tone: 'muted' })
  expect(pager && 'mono' in pager && pager.mono).toBeFalsy()
  expect(button(view, '‹')!.disabled).toBe(false)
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
  expect(buttons(view).map((b) => b.label)).toEqual(['← This space', '‹', '›', 'Expand', 'Open in browser'])
  expect(nodeOf(view, 'segmented')).toMatchObject({
    label: 'Show',
    value: 'preview',
    action: 'tab',
    options: [{ value: 'preview', label: 'Preview' }, { value: 'code', label: 'Code' }, { value: 'changes', label: 'Changes' }],
  })
  // The rarer actions are in ⋯; the dock is beside the chat already.
  expect(menuLabels(view)).toEqual([['Expand', 'Open in browser', 'Rename', 'Delete']])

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
  // Restored in the artifact's own file; what was the latest is kept under its own name.
  expect(readFileSync(join(dir, 'mock.html'), 'utf8')).toBe('<p>one</p>\n<p>same</p>')
  expect(readFileSync(join(dir, 'mock.v2.html'), 'utf8')).toBe('<p>two</p>\n<p>same</p>')
  expect(readFileSync(join(dir, 'mock.v1.html'), 'utf8')).toBe('<p>one</p>\n<p>same</p>')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).versions[2]).toMatchObject({ n: 3, restored: 1 })

  // The space's switch lets its pages load from the web; the list shows it.
  handle({ type: 'extension.space.set', chatId: app, extension: 'artifacts', key: 'web', value: true })
  const web = nodeOf(await panel(app, { name: 'list', value: true }), 'switch')!
  expect(web).toMatchObject({ setting: 'web', label: 'Load files from the internet', value: true })
  expect(web.hint).toContain('https')
  await panel(app, { name: 'list', value: false })
  expect(nodeOf(await panel(app), 'html')!.web).toBe(true)

  // The open artifact's title renames in place: its heading says so, Rename in its Actions opens that field, and
  // there's no form. Saving sends the new title; an empty or unchanged one changes nothing.
  expect(nodeOf(view, 'heading')).toMatchObject({ text: 'Mock', rename: `rename@${app}/mock` })
  const actions = nodeOf(view, 'actions')!
  expect(actions.items).toContainEqual({ label: 'Rename', rename: `rename@${app}/mock` })
  expect(nodes(view).some((n) => n.type === 'form' && n.fields.some((f) => f.name === 'title'))).toBe(false)
  view = await panel(app, { name: 'rename', value: ' Final mock ' })
  expect(nodeOf(view, 'heading')!.text).toBe('Final mock')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).title).toBe('Final mock')
  expect(nodeOf(await panel(app, { name: 'rename', value: ' ' }), 'heading')!.text).toBe('Final mock')
  // A refused title shows its error, and the panel stays as it was.
  expect(nodeOf(await panel(app, { name: 'rename', value: 'x'.repeat(500) }), 'heading')!.text).toBe('Final mock')
  expect(JSON.stringify(messages)).toMatch(/title/i)

  // Its row in the list renames in place too: the list says so, and a new title is saved; an empty one isn't.
  await panel(app, { name: 'rename-row', value: { key: `${app}/mock`, text: ' Launch mock ' } })
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).title).toBe('Launch mock')
  await panel(app, { name: 'rename-row', value: { key: `${app}/mock`, text: '  ' } })
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).title).toBe('Launch mock')
  const rows = nodeOf(await panel(app, { name: 'list', value: true }), 'list')!
  expect(rows).toMatchObject({ rename: 'rename-row' })
  expect(rows.items[0]).toMatchObject({ label: 'Launch mock', rename: { value: 'Launch mock' } })
  await panel(app, { name: 'list', value: false })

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
  expect(buttons(view).map((b) => b.label)).toEqual(['← Back'])
  // The same All › space path as the library's.
  expect(nodeOf(view, 'breadcrumb')).toMatchObject({ items: [{ label: 'All', action: { name: 'all-spaces' } }, { label: 'App' }] })
  view = await panel(app, { name: 'search', value: 'chart' })
  expect(listed(view)).toEqual(['Sales chart'])
  view = await panel(app, { name: 'search', value: 'nothing like it' })
  expect(nodeOf(view, 'list')!.empty).toBe('Nothing matches.')

  // A worker's dock shows its space's.
  const spawned = await tool(app, 'spawn_subagent', { task: 'Look' })
  await until(() => sessions.at(-1)!.prompt === 'Look')
  const worker = JSON.parse(spawned.text).chatId as string
  expect(listed(await panel(worker, { name: 'list', value: true }))).toEqual(['Notes', 'Sales chart'])

  // A space without any says so, once its list has drawn, and opens the library at All.
  const empty = create('Empty')
  view = await panel(empty)
  expect(nodeOf(view, 'list')!.empty).toContain('No artifacts in this space yet')
  expect(nodeOf(view, 'breadcrumb')).toMatchObject({ items: [{ label: 'All' }, { label: 'Empty' }] })
  expect(nodeOf(view, 'breadcrumb')).toMatchObject({ items: [{ action: { name: 'all-spaces' } }, {}] })
})

it('keeps a library of every space’s artifacts in a popup, filtered by space and searched, that opens one beside the chat', async () => {
  const { create, tool, library, panel, messages } = await start()
  const app = create('App')
  const other = create('Other')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p/>' })
  await tool(other, 'create_artifact', { title: 'Other chart', type: 'svg', content: '<svg/>' })

  // Two columns, on this space's at first.
  let view = await library(app)
  expect(view.type).toBe('split')
  expect(listed(view)).toEqual(['Sales chart'])
  expect(nodeOf(view, 'breadcrumb')!.items.at(-1)!.label).toBe('App')

  // All: each space as a folder; a search there finds every space's, the newest first with their space's name, the
  // open one still open.
  view = await library(app, { name: 'space', value: null })
  expect(nodeOf(view, 'list')!.items.map((i) => i.label)).toEqual(['App', 'Other'])
  view = await library(app, { name: 'search', value: 'chart' })
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
  expect(nodeOf(view, 'list')!.items[0]).toMatchObject({ detail: expect.stringMatching(/^Other · /), selected: false })
  expect(nodeOf(view, 'list')!.items[1]).toMatchObject({ selected: true })
  expect(nodeOf(view, 'list')!.items[0]!.badges).toBeUndefined()
  expect(nodeOf(view, 'search')).toMatchObject({ autofocus: true, submit: 'go' })
  expect(nodeOf(view, 'breadcrumb')!.items.map((i) => i.label)).toEqual(['All'])

  view = await library(app, { name: 'space', value: app })
  expect(listed(view)).toEqual(['Sales chart'])
  expect(nodeOf(view, 'list')!.items[0]!.detail).not.toContain('App')
  expect(nodeOf(view, 'breadcrumb')!.items.at(-1)!.label).toBe('App')
  view = await library(app, { name: 'space', value: null })
  view = await library(app, { name: 'search', value: 'sales' })
  expect(listed(view)).toEqual(['Sales chart'])
  view = await library(app, { name: 'go', value: 'sales' })
  expect(texts(view)).toContain('Sales chart')
  view = await library(app, { name: 'search', value: '' })

  // Clicking one opens it in the popup, with Open beside chat as a button and the rarer actions in ⋯.
  view = await library(app, { name: 'open', value: { space: other, slug: 'other-chart' } })
  expect(texts(view)).toContain('Other chart')
  expect(button(view, 'Open beside chat')).toMatchObject({ action: { name: 'beside', value: { space: other, slug: 'other-chart' } } })
  expect(menuLabels(view).at(-1)).toEqual(['Expand', 'Open in browser', 'Rename', 'Delete'])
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

  // In Home: the library, at All, but nothing opens beside it.
  view = await library('main')
  expect(nodeOf(view, 'list')!.items.map((i) => i.label)).toEqual(['Other', 'App'])
  expect(button(view, 'Open beside chat')).toBeUndefined()
  await library('main', { name: 'beside', value: { space: other, slug: 'other-chart' } })
  expect(JSON.stringify(messages)).toContain('Artifacts open beside a chat in a space')

  // Deleting one in the library closes it wherever it's open.
  view = await library(app, { name: 'delete', value: `${other}/other-chart` })
  expect(nodeOf(view, 'list')!.items.map((i) => `${i.label}: ${i.detail?.split(' · ')[0]}`)).toEqual(['App: 1 artifact'])
  // A space with no artifacts is left out of the folders, unless it's the one you're in.
  expect(nodeOf(await library('main'), 'list')!.items.map((i) => i.label)).toEqual(['App'])
  expect(nodeOf(await library(other, { name: 'space', value: null }), 'list')!.items.map((i) => `${i.label}: ${i.detail?.split(' · ')[0]}`)).toEqual([
    'Other: 0 artifacts',
    'App: 1 artifact',
  ])
  expect(listed(await library(app, { name: 'search', value: 'chart' }))).toEqual(['Sales chart'])
  expect(texts(await panel(app))).toContain('Sales chart')
  await library(app, { name: 'open', value: { space: other, slug: 'gone' } })
  expect(JSON.stringify(messages)).toContain('That artifact is gone')
})

it('says what artifacts are and how to get one, and nothing else, while no space has any', async () => {
  const { library, create, panel, tool } = await start()
  // In Home, which keeps none, it says where they're made.
  expect(await library('main')).toEqual({ type: 'empty', title: 'No artifacts yet', text: expect.stringMatching(/^Artifacts are things agents make.*ask in a space’s chat/) })
  const app = create('App')
  expect(await library(app)).toEqual({ type: 'empty', title: 'No artifacts yet', text: expect.stringMatching(/^Artifacts are things agents make.*“Make an artifact that/) })
  // The panel beside the chat says it too, with no internet switch until there's an artifact.
  let beside = await panel(app)
  expect(nodeOf(beside, 'list')!.empty).toContain('Artifacts are things agents make')
  expect(nodeOf(beside, 'switch')).toBeUndefined()
  await tool(app, 'create_artifact', { title: 'One', type: 'html', content: '<p/>' })
  beside = await panel(app, { name: 'list', value: true })
  expect(nodeOf(beside, 'switch')).toMatchObject({ setting: 'web' })
  expect(nodeOf(await library(app), 'switch')).toMatchObject({ setting: 'web' })
  // Gone again with the last one.
  await library(app, { name: 'delete', value: `${app}/one` })
  expect((await library(app)).type).toBe('empty')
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
  expect(nodeOf(card, 'text')!.text).toBe('ReferenceError: chart is not defined')
  const details = nodeOf(card, 'section')!
  expect(details).toMatchObject({ title: 'Details', open: false })
  expect(nodeOf(details, 'code')!.text).toBe('ReferenceError: chart is not defined')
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
  expect(readFileSync(join(dir, 'old-chart.html'), 'utf8')).toBe('<p>new</p>')
  expect(readFileSync(join(dir, 'old-chart.v1.html'), 'utf8')).toBe('<p>old</p>')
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

it('opens a file with the platform’s own opener', () => {
  expect(openerFor('darwin', '/a/v1.html')).toEqual(['open', ['/a/v1.html']])
  expect(openerFor('linux', '/a/v1.html')).toEqual(['xdg-open', ['/a/v1.html']])
  expect(openerFor('win32', 'C:\\a\\v1.html')).toEqual(['cmd', ['/c', 'start', '', 'C:\\a\\v1.html']])
  expect(slugOf('Sales: Q3 (draft)')).toBe('sales-q3-draft')
})

it('expands a page to fill the window, at the version shown, from its header or its card', async () => {
  const { create, tool, panel, library } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Lesson', type: 'html', content: '<p>one</p>' })
  await tool(app, 'update_artifact', { artifact: 'lesson', content: '<p>two</p>', change: 'Second' })
  await tool(app, 'create_artifact', { title: 'Counter', type: 'react', content: COMPONENT })
  await tool(app, 'create_artifact', { title: 'Notes', type: 'markdown', content: '# Hi' })

  // In the library, at v1: Expand is an icon button that opens the page popup, and sends that version.
  let view = await library(app, { name: 'show', value: { space: app, slug: 'lesson', version: 1 } })
  const expand = button(view, 'Expand')!
  expect(expand).toMatchObject({ icon: 'maximize', popup: 'page', keys: 'Mod+Shift+F', action: { name: 'expand', value: { space: app, slug: 'lesson', version: 1 } } })
  // Its Actions list has Expand too, on ⌘⇧F (Ctrl+Shift+F elsewhere), opening the same popup with the same version.
  expect(nodeOf(view, 'actions')!.items[0]).toEqual({
    label: 'Expand',
    action: { name: 'expand', value: { space: app, slug: 'lesson', version: 1 } },
    popup: 'page',
    keys: 'Mod+Shift+F',
    hint: 'Fill the window',
  })
  expect(button(view, 'Open in browser')).toMatchObject({ icon: 'external', action: { name: 'browser', value: { space: app, slug: 'lesson', version: 1 } } })
  await library(app, expand.action)
  let page = await panel(app, undefined, 'page')
  expect(texts(page)).toEqual(['Lesson', 'v1'])
  // Expanded from the library, it has the way back: the library opens again, still on that artifact and version.
  const back = button(page, '← Artifacts')!
  expect(back).toMatchObject({ popup: 'library' })
  await panel(app, back.action, 'page')
  view = await library(app)
  expect(texts(view)).toContain('v1 of 2')
  expect(nodeOf(page, 'html')).toMatchObject({ html: '<p>one</p>', label: 'Lesson', errors: `error:${app}/lesson@1` })
  expect(button(page, 'Open in browser')).toMatchObject({ icon: 'external' })

  // From a card, straight to the page panel: the latest version, and no version line for an artifact with one.
  page = await panel(app, { name: 'expand', value: { space: app, slug: 'counter', version: 1 } }, 'page')
  expect(texts(page)).toEqual(['Counter'])
  expect(button(page, '← Artifacts')).toBeUndefined()
  // Nor from the panel beside the chat, which is still there once the page closes.
  await panel(app, { name: 'expand', value: { space: app, slug: 'counter', version: 1 } })
  page = await panel(app, undefined, 'page')
  expect(button(page, '← Artifacts')).toBeUndefined()
  expect(nodeOf(page, 'html')!.libraries).toEqual(['tailwind', 'react'])
  // A React page needs Kothar's libraries, so it doesn't open in a browser.
  expect(button(page, 'Open in browser')).toBeUndefined()

  // A document has neither.
  view = await panel(app, { name: 'open', value: { space: app, slug: 'notes' } })
  expect(button(view, 'Expand')).toBeUndefined()
  expect(button(view, 'Open in browser')).toBeUndefined()
  expect(nodeOf(view, 'actions')!.items.some((i) => 'label' in i && i.label === 'Expand')).toBe(false)
  expect(texts(await panel(app, { name: 'expand', value: { space: app, slug: 'notes' } }, 'page'))).toEqual(['This artifact is gone.'])
})

it('lists each artifact an agent made or updated on the turn’s changes line, opening the library at that version', async () => {
  const { core, create, tool } = await start()
  const app = create('App')
  const linesOf = () => (core.chats().find((c) => c.id === app)?.entries ?? []).flatMap((e) => (e.type === 'turn.changes' ? [e.items] : []))
  await tool(app, 'create_artifact', { title: 'Counter', type: 'react', content: COMPONENT })
  await until(() => linesOf().length === 1)
  await tool(app, 'update_artifact', { artifact: 'counter', edits: [{ old: 'useState(0)', new: 'useState(10)' }], change: 'Start at ten' })
  await until(() => linesOf().length === 2)
  const show = (version: number) => ({ name: 'show', value: { space: app, slug: 'counter', version } })
  expect(linesOf()).toEqual([
    [{ kind: 'artifact', label: 'Counter', detail: 'new', extension: 'artifacts', panel: 'library', action: show(1) }],
    [{ kind: 'artifact', label: 'Counter', detail: 'v2', extension: 'artifacts', panel: 'library', action: show(2) }],
  ])
})
