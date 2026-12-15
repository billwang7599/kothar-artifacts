import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { listed, nodeOf, start } from './test-core.ts'

const sortOf = (view: ExtensionView) => nodeOf(view, 'sort')!
const labels = (view: ExtensionView) => nodeOf(view, 'list')!.items.map((i) => i.label)
// real-time: spaces out created and changed times, which the sort reads
const pause = () => new Promise((r) => setTimeout(r, 15))

it('sorts the library’s folders and a folder’s artifacts by what’s picked, this space on top', async () => {
  const { create, tool, library } = await start()
  const app = create('App')
  const bees = create('bees')
  const zoo = create('Zoo')
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# Plan' })
  await pause()
  await tool(zoo, 'create_artifact', { title: 'apes', type: 'markdown', content: 'a' })
  await pause()
  await tool(zoo, 'create_artifact', { title: 'Zebra', type: 'markdown', content: 'z' })
  await pause()
  await tool(bees, 'create_artifact', { title: 'Hive', type: 'markdown', content: 'h' })
  await pause()
  // Changing apes makes it the one changed last, though made first.
  await tool(zoo, 'update_artifact', { artifact: 'apes', content: 'a2' })

  let view = await library(app, { name: 'space', value: null })
  expect(sortOf(view)).toMatchObject({ value: 'activity', direction: 'desc', action: 'sort-folders' })
  expect(sortOf(view).options.map((o) => o.label)).toEqual(['Last activity', 'Name', 'Artifacts', 'Created'])
  expect(labels(view)).toEqual(['App', 'Zoo', 'bees'])
  view = await library(app, { name: 'sort-folders', value: { by: 'name', direction: 'asc' } })
  expect(labels(view)).toEqual(['App', 'bees', 'Zoo'])
  view = await library(app, { name: 'sort-folders', value: { by: 'count', direction: 'desc' } })
  expect(labels(view)).toEqual(['App', 'Zoo', 'bees'])

  view = await library(app, { name: 'space', value: zoo })
  expect(sortOf(view)).toMatchObject({ value: 'changed', direction: 'desc', action: 'sort-artifacts' })
  expect(sortOf(view).options.map((o) => o.label)).toEqual(['Last changed', 'Name', 'Created'])
  expect(listed(view)).toEqual(['apes', 'Zebra'])
  view = await library(app, { name: 'sort-artifacts', value: { by: 'created', direction: 'desc' } })
  expect(listed(view)).toEqual(['Zebra', 'apes'])
  view = await library(app, { name: 'sort-artifacts', value: { by: 'name', direction: 'desc' } })
  expect(listed(view)).toEqual(['Zebra', 'apes'])
  view = await library(app, { name: 'sort-artifacts', value: { by: 'name', direction: 'asc' } })
  expect(listed(view)).toEqual(['apes', 'Zebra'])
  // Kept: another chat's library opens in the same order.
  expect(sortOf(await library(zoo))).toMatchObject({ value: 'name', direction: 'asc' })
})
