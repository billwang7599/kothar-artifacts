import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { button, listed, nodeOf, nodes, start, texts, until } from './test-core.ts'

const crumbs = (view: ExtensionView) => nodeOf(view, 'breadcrumb')!
// Where the library is: the breadcrumb's last item.
const heading = (view: ExtensionView) => crumbs(view).items.at(-1)!.label
const switchOf = (view: ExtensionView) => nodes(view).find((n) => n.type === 'switch')
const folders = (view: ExtensionView) => nodeOf(view, 'list')!.items.map((i) => `${i.label}: ${i.detail}`)

async function twoSpaces() {
  const core = await start()
  const app = core.create('App')
  const other = core.create('Other')
  await core.tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p/>' })
  await core.tool(other, 'create_artifact', { title: 'Other chart', type: 'svg', content: '<svg/>' })
  return { ...core, app, other }
}

it('opens the library on this space, its newest artifact open, so one more click opens any other', async () => {
  const { app, tool, library } = await twoSpaces()
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# Plan' })
  let view = await library(app)
  expect(heading(view)).toBe('App')
  expect(listed(view)).toEqual(['Plan', 'Sales chart'])
  expect(crumbs(view)).toMatchObject({ label: 'Artifact folders', items: [{ label: 'All', action: { name: 'space', value: null } }, { label: 'App' }], up: { name: 'space', value: null } })
  expect(texts(view)).toContain('Plan')
  view = await library(app, nodeOf(view, 'list')!.items[1]!.action)
  expect(texts(view)).toContain('Sales chart')
  expect(nodes(view).some((n) => n.type === 'html')).toBe(true)
})

it('opens on this space in a worker too', async () => {
  const { app, tool, library, sessions } = await twoSpaces()
  const spawned = await tool(app, 'spawn_subagent', { task: 'Look' })
  await until(() => sessions.at(-1)!.prompt === 'Look')
  const worker = JSON.parse(spawned.text).chatId as string
  const view = await library(worker)
  expect(heading(view)).toBe('App')
  expect(listed(view)).toEqual(['Sales chart'])
})

it('opens at All in Home, which keeps none of its own, without Open beside chat', async () => {
  const { library } = await twoSpaces()
  const view = await library('main')
  expect(heading(view)).toBe('All')
  expect(crumbs(view).up).toBeUndefined()
  expect(folders(view)).toEqual([expect.stringMatching(/^Other: 1 artifact · /), expect.stringMatching(/^App: 1 artifact · /)])
  expect(button(view, 'Open beside chat')).toBeUndefined()
  expect(switchOf(view)).toBeUndefined()
})

it('keeps each chat’s scope and open artifact its own', async () => {
  const { app, other, library } = await twoSpaces()
  await library(app, { name: 'space', value: null })
  await library(app, { name: 'search', value: 'chart' })
  await library(app, { name: 'open', value: { space: other, slug: 'other-chart' } })

  let view = await library(other)
  expect(heading(view)).toBe('Other')
  expect(listed(view)).toEqual(['Other chart'])
  expect(nodeOf(view, 'search')!.value).toBe('')
  view = await library('main')
  expect(heading(view)).toBe('All')
  expect(nodeOf(view, 'search')!.value).toBe('')

  // Back in the first chat, it reopens where that chat left it.
  view = await library(app)
  expect(heading(view)).toBe('All')
  expect(nodeOf(view, 'search')!.value).toBe('chart')
  expect(nodeOf(view, 'list')!.items.find((i) => i.selected)!.label).toBe('Other chart')
})

it('goes up to All, every space as a folder with its count, searches every space there, and opens any space', async () => {
  const { app, other, library } = await twoSpaces()
  let view = await library(app, { name: 'space', value: null })
  expect(heading(view)).toBe('All')
  expect(nodeOf(view, 'list')!.label).toBe('Spaces')
  // This space first, marked.
  expect(folders(view)).toEqual([expect.stringMatching(/^App: 1 artifact · /), expect.stringMatching(/^Other: 1 artifact · /)])
  expect(nodeOf(view, 'list')!.items[0]).toMatchObject({ badges: [{ text: 'This space' }], action: { name: 'space', value: app } })
  expect(nodeOf(view, 'search')).toMatchObject({ key: 'all', placeholder: 'Search all artifacts' })
  // A search at All finds every space's, and says where each is.
  view = await library(app, { name: 'search', value: 'chart' })
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
  expect(nodeOf(view, 'list')!.items.find((i) => i.label === 'Other chart')!.detail).toMatch(/^Other · /)
  // Into another space: only its, and its search looks only there.
  view = await library(app, { name: 'space', value: other })
  expect(heading(view)).toBe('Other')
  expect(nodeOf(view, 'search')).toMatchObject({ key: other, value: '' })
  expect(listed(view)).toEqual(['Other chart'])
  view = await library(app, { name: 'search', value: 'sales' })
  expect(listed(view)).toEqual([])
})

it('opens the library at All from the dock’s All spaces, as the old link to every space did', async () => {
  const { app, library, panel } = await twoSpaces()
  await library(app, { name: 'space', value: app })
  const dock = await panel(app, { name: 'list', value: true })
  const path = crumbs(dock) as Extract<ExtensionView, { type: 'breadcrumb' }>
  const all = path.items[0]!
  expect(all).toMatchObject({ label: 'All', action: { name: 'all-spaces' } })
  await panel(app, all.action!)
  expect(heading(await library(app))).toBe('All')
})

it('says a space has none yet, and offers all spaces when others have some', async () => {
  const { create, library } = await twoSpaces()
  const empty = create('Empty')
  let view = await library(empty)
  expect(heading(view)).toBe('Empty')
  expect(nodeOf(view, 'list')).toMatchObject({ items: [] })
  const none = nodeOf(view, 'empty')!
  expect(none.text).toMatch(/^Artifacts are things agents make/)
  expect(switchOf(view)).toBeUndefined()
  expect(none).toMatchObject({ title: 'No artifacts in this space yet', action: { label: 'Show all spaces', action: { name: 'space', value: null } } })
  view = await library(empty, none.action!.action)
  expect(folders(view).map((f) => f.split(':')[0])).toEqual(['Empty', 'Other', 'App'])
})

it('shows the web switch for this space while the library shows this space, and saves it per space', async () => {
  const { app, other, library, handle } = await twoSpaces()
  let view = await library(app)
  expect(switchOf(view)).toMatchObject({ setting: 'web', label: 'Load files from the internet', value: false })
  expect(texts(view).some((t) => t.startsWith('Lets App’s artifacts load'))).toBe(true)

  handle({ type: 'extension.space.set', chatId: app, extension: 'artifacts', key: 'web', value: true })
  view = await library(app)
  expect(switchOf(view)).toMatchObject({ value: true })
  expect(nodeOf(view, 'html')!.web).toBe(true)
  expect(switchOf(await library(other))).toMatchObject({ value: false })

  // Not while it shows other spaces: the switch acts on this one.
  expect(switchOf(await library(app, { name: 'space', value: null }))).toBeUndefined()
  expect(switchOf(await library(app, { name: 'space', value: other }))).toBeUndefined()
})

