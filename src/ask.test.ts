import { expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { askMessage } from './index.ts'
import { button, nodeOf, start, texts, until } from './test-core.ts'

const askForm = (view: ExtensionView) => {
  const form = nodeOf(view, 'form')
  return form?.fields[0]?.name === 'change' ? form : undefined
}

it('sends the user’s words to the chat it’s open in, naming the artifact and its version', async () => {
  const { create, tool, panel, sessions } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p>1</p>' })
  let view = await panel(app)
  expect(askForm(view)?.submit).toEqual({ label: 'Ask', action: `ask@${app}/sales-chart` })
  view = await panel(app, { name: 'ask', value: { change: 'Make it a bar chart' } })
  await until(() => sessions.at(-1)!.prompt?.includes('Change the artifact') === true)
  expect(sessions.at(-1)!.prompt).toContain('Change the artifact “Sales chart” (sales-chart, v1): Make it a bar chart\n\nSave it with update_artifact.')
  expect(texts(view)).toContain('Sent to App. The new version opens here when it\'s saved.')
  // A new form key, so the box starts empty for the next ask.
  expect(askForm(view)?.key).toBe(`ask:${app}/sales-chart:1`)
})

it('suggests a change that fits the kind of artifact, never a chart for one that has none', async () => {
  const { create, tool, panel } = await start()
  const app = create('App')
  const suggested = async (type: string, language?: string) => {
    const made = await tool(app, 'create_artifact', { title: `A ${type}`, type, content: type === 'svg' ? '<svg/>' : 'a,b\n1,2\n', ...(language && { language }) })
    expect(made.isError).toBe(false)
    return askForm(await panel(app))!.fields[0]!.placeholder
  }
  expect(await suggested('code', 'python')).toBe('Say what to change')
  for (const type of ['html', 'react', 'svg', 'mermaid', 'markdown', 'csv']) {
    const words = await suggested(type)
    expect(words, type).toBeTruthy()
    expect(words, type).not.toMatch(/chart/i)
  }
})

it('forgets the sent line once the new version is saved', async () => {
  const { create, tool, panel, handle } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p>1</p>' })
  await panel(app, { name: 'ask', value: { change: 'Bigger' } })
  handle({ type: 'chat.interrupt', chatId: app })
  await tool(app, 'update_artifact', { artifact: 'sales-chart', content: '<p>2</p>' })
  const view = await panel(app)
  expect(texts(view).some((t) => t.startsWith('Sent to'))).toBe(false)
})

it('refuses an empty ask under its field, sending nothing', async () => {
  const { create, tool, handle, messages, sessions } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p>1</p>' })
  const prompts = sessions.length
  const seen = messages.length
  handle({ type: 'extension.panel.action', chatId: app, extension: 'artifacts', panel: 'artifacts', action: { name: `ask@${app}/sales-chart`, value: { change: '   ' } } })
  await until(() => messages.slice(seen).some((m) => m.type === 'extension.panel' && m.chatId === app))
  const shown = messages.slice(seen).findLast((m) => m.type === 'extension.panel' && m.chatId === app)
  const form = shown?.type === 'extension.panel' && shown.view ? askForm(shown.view) : undefined
  expect(form?.fields[0]?.error ?? (shown?.type === 'extension.panel' ? shown.error : undefined)).toBe('Say what to change')
  expect(sessions.length).toBe(prompts)
})

it('says which version the user was looking at when it isn’t the latest', () => {
  expect(askMessage({ title: 'Plan', slug: 'plan' }, 1, 3, 'Keep the intro')).toBe(
    'Change the artifact “Plan” (plan, v1, an earlier version (the latest is v3; read_artifact reads v1)): Keep the intro\n\nSave it with update_artifact.',
  )
})

it('sends from the library in another space’s chat to the chat that made the version', async () => {
  const { create, tool, library, sessions } = await start()
  const app = create('App')
  const other = create('Other')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p>1</p>' })
  await library(other, { name: 'space', value: null })
  await library(other, { name: 'open', value: { space: app, slug: 'sales-chart' } })
  const view = await library(other, { name: 'ask', value: { change: 'Add a legend' } })
  await until(() => sessions.some((s) => s.prompt?.includes('Add a legend')))
  expect(sessions.find((s) => s.prompt?.includes('Add a legend'))!.options.cwd).toContain(app)
  expect(texts(view)).toContain('Sent to App. The new version opens here when it\'s saved.')
})

it('changes the artifact it was typed under, also when an agent has opened another one meanwhile', async () => {
  const { create, tool, panel, sessions } = await start()
  const app = create('App')
  const read = async (artifact: string) => (await tool(app, 'read_artifact', { artifact })).text
  await tool(app, 'create_artifact', { title: 'Mine', type: 'html', content: '<p>1</p>' })
  await tool(app, 'update_artifact', { artifact: 'mine', content: '<p>2</p>' })
  let view = await panel(app, { name: 'version', value: 1 })
  const ask = askForm(view)!.submit.action
  const restore = button(view, 'Restore this version')!.action
  const rename = JSON.stringify(view).match(/"rename":"([^"]+)"/)![1]!
  // Making one opens it.
  await tool(app, 'create_artifact', { title: 'Other', type: 'html', content: '<p>other 1</p>' })
  await tool(app, 'update_artifact', { artifact: 'other', content: '<p>other 2</p>' })
  await panel(app, { name: ask, value: { change: 'Bigger' } })
  await until(() => sessions.some((s) => s.prompt?.includes('Bigger')))
  expect(sessions.find((s) => s.prompt?.includes('Bigger'))!.prompt).toContain('Change the artifact “Mine”')
  await panel(app, restore)
  await panel(app, { name: rename, value: 'Renamed' })
  expect(await read('mine')).toMatch(/^Renamed .*v3 of 3\n\n<p>1<\/p>$/)
  expect(await read('other')).toMatch(/^Other .*v2 of 2\n\n<p>other 2<\/p>$/)
  // The other one stays open.
  view = await panel(app)
  expect(texts(view)).toContain('Other')
})
