import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { button, listed, menus, nodeOf, nodes, start, texts, until } from './test-core.ts'

const rows = (view: ExtensionView) => nodeOf(view, 'list')!.items

// A space with two artifacts, Kept the newer, and Sales chart's artifact.json then holding text.
async function withDamaged(text: string | ((meta: string) => string)) {
  const core = await start()
  const app = core.create('App')
  await core.tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<h1>Sales</h1>' })
  await core.tool(app, 'create_artifact', { title: 'Kept', type: 'markdown', content: '# Kept' })
  const root = join(core.garage, 'chats', app, 'artifacts')
  const dir = join(root, 'sales-chart')
  const meta = join(dir, 'artifact.json')
  writeFileSync(meta, typeof text === 'string' ? text : text(readFileSync(meta, 'utf8')))
  const files = () => Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]))
  return { ...core, app, root, dir, files, at: { space: app, slug: 'sales-chart' } }
}

it.each<[string, string | ((meta: string) => string)]>([
  ['emptied', ''],
  ['cut short', (meta) => meta.slice(0, meta.length / 2)],
  ['junk', '\u0000\u0001 not json'],
  ['JSON that isn’t an artifact', 'null'],
  ['without its versions', '{}'],
  ['with a version that has no date', '{"title":"Sales chart","layout":"named","versions":[{"n":1}]}'],
])('lists an artifact whose artifact.json is %s as damaged, and leaves the others and its files alone', async (_how, text) => {
  const { app, library, tool, files, dir, at, messages } = await withDamaged(text)
  const before = files()

  // It's listed last, and the newest whole one still opens by itself.
  let view = await library(app)
  expect(listed(view)).toEqual(['Kept', 'sales-chart'])
  expect(rows(view)[1]).toMatchObject({ detail: 'Damaged' })
  expect(rows(view)[1]!.rename).toBeUndefined()
  expect(button(view, 'Ask')).toBeUndefined()
  expect(texts(view)).toContain('Kept')

  // Opened, it says what's wrong and where its files are, with nothing that could change them.
  view = await library(app, rows(view)[1]!.action)
  expect(texts(view)).toEqual(expect.arrayContaining(['sales-chart', 'This artifact is damaged', dir]))
  expect(menus(nodeOf(view, 'split')!.main)).toEqual([])
  expect(nodes(nodeOf(view, 'split')!.main).some((n) => n.type === 'form' || n.type === 'html')).toBe(false)

  // Neither can an action sent for it anyway, nor a new artifact with its name.
  for (const action of [
    { name: 'rename-row', value: { key: `${app}/sales-chart`, text: 'New name' } },
    { name: 'delete', value: `${app}/sales-chart` },
    { name: 'browser', value: at },
    { name: `ask@${app}/sales-chart`, value: { change: 'Bigger' } },
  ]) {
    const seen = messages.length
    await library(app, action)
    await until(() => JSON.stringify(messages.slice(seen)).includes(`sales-chart is damaged. Its files are in ${dir}`))
  }
  expect((await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<h1>Again</h1>' })).isError).toBe(false)
  expect(listed(await library(app))).toEqual(['Sales chart', 'Kept', 'sales-chart'])
  expect(files()).toEqual(before)
})

it('shows it in the panel beside the chat, on its page and at All too', async () => {
  const { app, dir, library, panel, at } = await withDamaged('')
  let view = await panel(app, { name: 'list', value: true })
  expect(listed(view)).toEqual(['Kept', 'sales-chart'])
  view = await panel(app, { name: 'open', value: at })
  expect(texts(view)).toContain(dir)
  // An older card's Expand.
  expect(texts(await panel(app, { name: 'expand', value: at }, 'page'))).toContain(dir)
  await library(app, { name: 'space', value: null })
  expect(rows(await library(app, { name: 'search', value: 'sales' }))[0]).toMatchObject({ label: 'sales-chart', detail: 'App · Damaged' })
})

it('says so when the only artifact is damaged, and doesn’t list a folder with no artifact.json', async () => {
  const { garage, create, tool, library } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Only', type: 'svg', content: '<svg/>' })
  const root = join(garage, 'chats', app, 'artifacts')
  writeFileSync(join(root, 'only', 'artifact.json'), '{')
  mkdirSync(join(root, 'half-made'))
  const view = await library(app)
  expect(listed(view)).toEqual(['only'])
  expect(texts(view)).toContain('This artifact is damaged')
})
