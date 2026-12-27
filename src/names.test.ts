import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { slugOf } from './index.ts'
import { start } from './test-core.ts'

// What an artifact's folder and files are called: its title's own letters, whatever the script, and never the file its
// details are kept in.

it('keeps the content of a JSON artifact whatever its title, through a change', async () => {
  const { create, tool } = await start()
  const app = create('App')
  for (const title of ['Настройки', 'Artifact', '🎉', 'artifact!']) {
    const made = JSON.parse((await tool(app, 'create_artifact', { title, type: 'code', language: 'json', content: '{"a":1}' })).text)
    expect(readFileSync(made.path, 'utf8')).toBe('{"a":1}')
    const next = JSON.parse((await tool(app, 'update_artifact', { artifact: made.name, content: '{"a":2}' })).text)
    expect(next.path).toBe(made.path)
    expect((await tool(app, 'read_artifact', { artifact: made.name })).text).toMatch(/v2 of 2\n\n\{"a":2\}$/)
    expect((await tool(app, 'read_artifact', { artifact: made.name, version: 1 })).text).toMatch(/\n\n\{"a":1\}$/)
  }
})

it('names an artifact in its title’s own letters, and finds it by title or name', async () => {
  const { create, tool } = await start()
  const app = create('App')
  const names = { 'План на квартал': 'план-на-квартал', '売上 レポート': '売上-レポート', 'تقرير': 'تقرير', 'Café menu': 'cafe-menu' }
  for (const [title, name] of Object.entries(names)) {
    expect(JSON.parse((await tool(app, 'create_artifact', { title, type: 'html', content: `<p>${title}</p>` })).text)).toMatchObject({ name, title })
    expect((await tool(app, 'read_artifact', { artifact: name })).text).toContain(`<p>${title}</p>`)
    expect((await tool(app, 'read_artifact', { artifact: title })).text).toContain(`<p>${title}</p>`)
  }
  expect(slugOf('日本 2026')).not.toBe(slugOf('中国 2026'))
  expect(slugOf('Sales: Q3 (draft)')).toBe('sales-q3-draft')
})

// As 1.1.0 left one: its details over its content.
const lost = (garage: string, app: string, extra: Record<string, string> = {}) => {
  const dir = join(garage, 'chats', app, 'artifacts', 'artifact')
  mkdirSync(dir, { recursive: true })
  const meta = { title: 'Настройки', type: 'code', language: 'json', description: '', createdAt: '2026-12-01T10:00:00.000Z', versions: [{ n: 1, at: '2026-12-01T10:00:00.000Z', chatId: app }], layout: 'named' }
  writeFileSync(join(dir, 'artifact.json'), JSON.stringify(meta))
  for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text)
  return dir
}

it('opens a JSON artifact saved by an earlier version under its old name, and keeps what’s saved to it from now on', async () => {
  const { garage, create, tool } = await start()
  const app = create('App')
  const dir = lost(garage, app)
  expect(JSON.parse((await tool(app, 'list_artifacts')).text)).toMatchObject([{ name: 'artifact', title: 'Настройки', version: 1 }])
  await tool(app, 'update_artifact', { artifact: 'artifact', content: '{"a":2}' })
  expect((await tool(app, 'read_artifact', { artifact: 'artifact' })).text).toMatch(/v2 of 2\n\n\{"a":2\}$/)
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'))).toMatchObject({ title: 'Настройки', versions: [{ n: 1 }, { n: 2 }] })
})

it('brings back the content of one from before the layout, whose own file was left beside its details', async () => {
  const { garage, create, tool } = await start()
  const app = create('App')
  const dir = lost(garage, app, { 'v1.json': '{"kept":true}' })
  expect((await tool(app, 'read_artifact', { artifact: 'artifact' })).text).toMatch(/\n\n\{"kept":true\}$/)
  expect(existsSync(join(dir, 'v1.json'))).toBe(true)
})
