import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { button, listed, menus, nodeOf, nodes, start, texts, until } from './test-core.ts'

const heading = (view: ExtensionView) => nodeOf(view, 'heading')!.text
const switchOf = (view: ExtensionView) => nodes(view).find((n) => n.type === 'switch')
const filter = (view: ExtensionView) => menus(view).find((m) => m.label === 'Show artifacts from')!
const checked = (view: ExtensionView) => filter(view).items.flatMap((i) => ('checked' in i && i.checked ? [i.label] : []))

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
  expect(checked(view)).toEqual(['App'])
  expect(texts(view)).toContain('Plan')
  view = await library(app, nodeOf(view, 'list')!.items[1]!.action)
  expect(texts(view)).toContain('Sales chart')
  expect(nodes(view).some((n) => n.type === 'html')).toBe(true)
})

it('opens on this space in a worker too', async () => {
  const { app, tool, library, sessions } = await twoSpaces()
  const spawned = await tool(app, 'spawn_worker', { task: 'Look' })
  await until(() => sessions.at(-1)!.prompt === 'Look')
  const worker = JSON.parse(spawned.text).chatId as string
  const view = await library(worker)
  expect(heading(view)).toBe('App')
  expect(listed(view)).toEqual(['Sales chart'])
})

it('opens on all spaces in Home, which keeps none of its own, without Open beside chat', async () => {
  const { library } = await twoSpaces()
  const view = await library('main')
  expect(heading(view)).toBe('All artifacts')
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
  expect(checked(view)).toEqual(['All spaces'])
  expect(button(view, 'Open beside chat')).toBeUndefined()
  expect(switchOf(view)).toBeUndefined()
})

it('keeps each chat’s scope and open artifact its own', async () => {
  const { app, other, library } = await twoSpaces()
  await library(app, { name: 'space', value: null })
  await library(app, { name: 'open', value: { space: other, slug: 'other-chart' } })
  await library(app, { name: 'search', value: 'chart' })

  let view = await library(other)
  expect(heading(view)).toBe('Other')
  expect(listed(view)).toEqual(['Other chart'])
  expect(nodeOf(view, 'search')!.value).toBe('')
  view = await library('main')
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])

  // Back in the first chat, it reopens where that chat left it.
  view = await library(app)
  expect(heading(view)).toBe('All artifacts')
  expect(nodeOf(view, 'search')!.value).toBe('chart')
  expect(nodeOf(view, 'list')!.items.find((i) => i.selected)!.label).toBe('Other chart')
})

it('picks all spaces or any one space from the ⋯ filter', async () => {
  const { app, other, library } = await twoSpaces()
  let view = await library(app)
  expect(filter(view).items.flatMap((i) => ('label' in i ? [i.label] : []))).toEqual(['All spaces', 'App', 'Other'])
  view = await library(app, { name: 'space', value: null })
  expect(heading(view)).toBe('All artifacts')
  expect(checked(view)).toEqual(['All spaces'])
  expect(nodeOf(view, 'list')!.items.find((i) => i.label === 'Other chart')!.detail).toMatch(/^Other · /)
  view = await library(app, { name: 'space', value: other })
  expect(heading(view)).toBe('Other')
  expect(listed(view)).toEqual(['Other chart'])
})

it('says a space has none yet, and offers all spaces when others have some', async () => {
  const { create, library } = await twoSpaces()
  const empty = create('Empty')
  let view = await library(empty)
  expect(heading(view)).toBe('Empty')
  expect(nodeOf(view, 'list')).toBeUndefined()
  const none = nodeOf(view, 'empty')!
  expect(none).toMatchObject({ title: 'No artifacts in this space yet', action: { label: 'Show all spaces', action: { name: 'space', value: null } } })
  view = await library(empty, none.action!.action)
  expect(listed(view)).toEqual(['Other chart', 'Sales chart'])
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

