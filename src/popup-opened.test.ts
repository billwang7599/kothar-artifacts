import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import type { ClientMessage } from '@kothar/core/shared'
import { listed, nodeOf, start, until } from './test-core.ts'

const split = (view: ExtensionView) => {
  if (view.type !== 'split') throw new Error(`Not a split: ${view.type}`)
  return view
}

it('opens the library from its launcher or keys on this space’s list, not the artifact open last', async () => {
  const t = await start()
  const app = t.create('App')
  const other = t.create('Other')
  await t.tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p/>' })
  await t.tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# Plan' })
  await t.tool(other, 'create_artifact', { title: 'Other chart', type: 'svg', content: '<svg/>' })
  // Fresh, nothing picked yet: a narrow library shows the list.
  let view = await t.library(app)
  expect(split(view).open).toBe(false)
  // Every space, then an older artifact picked: a narrow library shows it.
  await t.library(app, { name: 'space', value: null })
  view = await t.library(app, { name: 'search', value: 'chart' })
  view = await t.library(app, nodeOf(view, 'list')!.items.find((i) => i.label === 'Sales chart')!.action)
  expect(split(view).open).toBe(true)
  // Reopened by a row's popup or a redraw: as it was.
  view = await t.library(app)
  expect(split(view).open).toBe(true)
  expect(listed(view)).toContain('Other chart')
  // Reopened from its launcher: this space, its newest beside the list, and the list in a narrow window.
  const seen = t.messages.filter((m) => m.type === 'extension.panel' && m.chatId === app).length
  t.handle({ type: 'extension.panel.get', chatId: app, extension: 'artifacts', panel: 'library', opened: true } as ClientMessage)
  await until(() => t.messages.filter((m) => m.type === 'extension.panel' && m.chatId === app).length > seen)
  const shown = t.messages.findLast((m) => m.type === 'extension.panel' && m.chatId === app)
  view = shown?.type === 'extension.panel' ? shown.view! : view
  expect(split(view).open).toBe(false)
  expect(listed(view)).toEqual(['Plan', 'Sales chart'])
  expect(nodeOf(view, 'breadcrumb')!.items.at(-1)!.label).toBe('App')
})
