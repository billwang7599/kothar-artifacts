import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { toolDescription } from './index.ts'
import { button, nodeOf, start, texts } from './test-core.ts'

// An artifact keeps one name and one file for its latest version: a change overwrites it in place, the version it
// replaces is kept under its own name, and everything that has it open shows the newest without opening anything new.

it('keeps the latest in the same file, overwritten in place, and each earlier one under its own name', async () => {
  const { garage, create, tool } = await start()
  const app = create('App')
  const made = JSON.parse((await tool(app, 'create_artifact', { title: 'Lesson', type: 'html', content: '<p>one</p>' })).text)
  const dir = join(garage, 'chats', app, 'artifacts', 'lesson')
  const file = join(dir, 'lesson.html')
  expect(made.path).toBe(file)

  const two = JSON.parse((await tool(app, 'update_artifact', { artifact: 'lesson', content: '<p>two</p>', change: 'Second' })).text)
  const three = JSON.parse((await tool(app, 'update_artifact', { artifact: 'lesson', edits: [{ old: 'two', new: 'three' }] })).text)
  // The same path every time, holding the newest.
  expect([two.path, three.path]).toEqual([file, file])
  expect(three.version).toBe(3)
  expect(readFileSync(file, 'utf8')).toBe('<p>three</p>')
  // The earlier ones, each under its own name; nothing else.
  expect(readdirSync(dir).sort()).toEqual(['artifact.json', 'lesson.html', 'lesson.v1.html', 'lesson.v2.html'])
  expect(readFileSync(join(dir, 'lesson.v1.html'), 'utf8')).toBe('<p>one</p>')
  expect(readFileSync(join(dir, 'lesson.v2.html'), 'utf8')).toBe('<p>two</p>')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8'))).toMatchObject({ layout: 'named', versions: [{ n: 1 }, { n: 2, change: 'Second' }, { n: 3 }] })
  // Earlier versions still read by number.
  expect((await tool(app, 'read_artifact', { artifact: 'lesson', version: 1 })).text).toMatch(/v1 of 3\n\n<p>one<\/p>$/)
  expect((await tool(app, 'read_artifact', { artifact: 'lesson' })).text).toMatch(/v3 of 3\n\n<p>three<\/p>$/)

  // A later change still goes in the same file.
  await tool(app, 'update_artifact', { artifact: 'lesson', content: '<p>four</p>' })
  expect(JSON.parse((await tool(app, 'list_artifacts')).text)[0]).toMatchObject({ name: 'lesson', version: 4, path: file })
})

it('restores an earlier version into the same file, keeping the one it replaces', async () => {
  const { garage, create, tool, panel } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Plan', type: 'markdown', content: '# One' })
  await tool(app, 'update_artifact', { artifact: 'plan', content: '# Two' })
  const dir = join(garage, 'chats', app, 'artifacts', 'plan')

  await panel(app, { name: 'version', value: 1 })
  const view = await panel(app, { name: 'restore', value: 1 })
  expect(texts(view)).toContain('v3 of 3')
  expect(readFileSync(join(dir, 'plan.md'), 'utf8')).toBe('# One')
  expect(readFileSync(join(dir, 'plan.v2.md'), 'utf8')).toBe('# Two')
  expect(readFileSync(join(dir, 'plan.v1.md'), 'utf8')).toBe('# One')
  expect(JSON.parse(readFileSync(join(dir, 'artifact.json'), 'utf8')).versions.at(-1)).toMatchObject({ n: 3, restored: 1 })
  // And back again: v2's content is the latest, in the same file, and v3 is kept.
  await panel(app, { name: 'version', value: 2 })
  await panel(app, { name: 'restore', value: 2 })
  expect(readFileSync(join(dir, 'plan.md'), 'utf8')).toBe('# Two')
  expect(readFileSync(join(dir, 'plan.v3.md'), 'utf8')).toBe('# One')
})

it('shows the new version wherever the artifact is open: the panel, the expanded page, and a card’s buttons', async () => {
  const { create, tool, panel, messages } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Lesson', type: 'html', content: '<p>one</p>' })
  // Expanded from the panel at the latest, and from the first card.
  let view = await panel(app)
  await panel(app, button(view, 'Expand')!.action)
  expect(nodeOf(await panel(app, undefined, 'page'), 'html')!.html).toBe('<p>one</p>')

  await tool(app, 'update_artifact', { artifact: 'lesson', content: '<p>two</p>' })
  view = await panel(app)
  expect(nodeOf(view, 'html')!.html).toBe('<p>two</p>')
  // The expanded page follows the latest; nothing needs opening again.
  const page = await panel(app, undefined, 'page')
  expect(nodeOf(page, 'html')!.html).toBe('<p>two</p>')
  expect(texts(page)).toContain('v2')

  // The first card's Expand opens the artifact as it is now, not v1.
  const first = messages.find((m) => m.type === 'chat.entry' && m.chatId === app && m.entry.type === 'extension.note')
  const card = first?.type === 'chat.entry' && first.entry.type === 'extension.note' ? first.entry.card : undefined
  const expand = card?.buttons?.find((b) => b.label === 'Expand')
  expect(expand?.action).toEqual({ name: 'expand', value: { space: app, slug: 'lesson' } })
  await panel(app, expand!.action, 'page')
  await tool(app, 'update_artifact', { artifact: 'lesson', content: '<p>three</p>' })
  expect(nodeOf(await panel(app, undefined, 'page'), 'html')!.html).toBe('<p>three</p>')
})

it('refuses a second artifact with the same title, pointing to update_artifact, and says so in the tools', async () => {
  const { create, tool } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Sales chart', type: 'html', content: '<p>1</p>' })
  const again = await tool(app, 'create_artifact', { title: 'sales chart', type: 'html', content: '<p>2</p>' })
  expect(again.isError).toBe(true)
  expect(again.text).toContain('update_artifact')
  expect(again.text).toContain('sales-chart')
  expect(JSON.parse((await tool(app, 'list_artifacts')).text)).toHaveLength(1)
  // Another title is another artifact.
  expect((await tool(app, 'create_artifact', { title: 'Sales table', type: 'csv', content: 'a,b\n1,2\n' })).isError).toBe(false)

  expect(toolDescription.create).toContain('never create_artifact again')
  expect(toolDescription.update).toContain('same name and file')
  expect(toolDescription.update).toContain('not create_artifact')
})

it('moves an artifact saved a file per version to one file for the latest, keeping every version', async () => {
  const { garage, create, tool, panel } = await start()
  const app = create('App')
  const at = '2026-01-01T00:00:00.000Z'
  const versions = [{ n: 1, at }, { n: 2, at, change: 'Second' }, { n: 3, at }]
  // An artifact named v1, so its own file is v1.html: the same name its first version had before.
  const legacy = (slug: string) => {
    const dir = join(garage, 'chats', app, 'artifacts', slug)
    mkdirSync(dir, { recursive: true })
    for (const n of [1, 2, 3]) writeFileSync(join(dir, `v${n}.html`), `<p>${slug} ${n}</p>`)
    writeFileSync(join(dir, 'artifact.json'), JSON.stringify({ title: slug, type: 'html', description: '', createdAt: at, versions }))
    return dir
  }
  const dir = legacy('chart')
  const tricky = legacy('v1')

  const list = JSON.parse((await tool(app, 'list_artifacts')).text) as { name: string; version: number; path: string }[]
  expect(list.map((a) => [a.name, a.version, a.path]).sort()).toEqual([
    ['chart', 3, join(dir, 'chart.html')],
    ['v1', 3, join(tricky, 'v1.html')],
  ])
  for (const [d, slug] of [[dir, 'chart'], [tricky, 'v1']] as const) {
    expect(readdirSync(d).sort()).toEqual(['artifact.json', `${slug}.html`, `${slug}.v1.html`, `${slug}.v2.html`].sort())
    expect(readFileSync(join(d, `${slug}.html`), 'utf8')).toBe(`<p>${slug} 3</p>`)
    expect(readFileSync(join(d, `${slug}.v1.html`), 'utf8')).toBe(`<p>${slug} 1</p>`)
    expect(readFileSync(join(d, `${slug}.v2.html`), 'utf8')).toBe(`<p>${slug} 2</p>`)
    expect(JSON.parse(readFileSync(join(d, 'artifact.json'), 'utf8'))).toMatchObject({ layout: 'named', versions })
  }
  // Every version still opens, and the next change goes into the same file.
  await panel(app, { name: 'open', value: { space: app, slug: 'chart' } })
  expect(nodeOf(await panel(app, { name: 'version', value: 1 }), 'html')!.html).toBe('<p>chart 1</p>')
  await tool(app, 'update_artifact', { artifact: 'chart', content: '<p>chart 4</p>' })
  expect(readFileSync(join(dir, 'chart.html'), 'utf8')).toBe('<p>chart 4</p>')
  expect(readFileSync(join(dir, 'chart.v3.html'), 'utf8')).toBe('<p>chart 3</p>')
  expect(existsSync(join(dir, 'v3.html'))).toBe(false)
})

it('finishes a move cut off halfway without putting one version over another', async () => {
  const { garage, create, tool } = await start()
  const app = create('App')
  const at = '2026-01-01T00:00:00.000Z'
  const dir = join(garage, 'chats', app, 'artifacts', 'v1')
  mkdirSync(dir, { recursive: true })
  // v1.html already moved to v1.v1.html, and the latest (v2) already moved to v1.html; the record not yet rewritten.
  writeFileSync(join(dir, 'v1.v1.html'), '<p>first</p>')
  writeFileSync(join(dir, 'v1.html'), '<p>second</p>')
  writeFileSync(join(dir, 'artifact.json'), JSON.stringify({ title: 'V1', type: 'html', description: '', createdAt: at, versions: [{ n: 1, at }, { n: 2, at }] }))
  expect((await tool(app, 'read_artifact', { artifact: 'v1' })).text).toMatch(/v2 of 2\n\n<p>second<\/p>$/)
  expect((await tool(app, 'read_artifact', { artifact: 'v1', version: 1 })).text).toMatch(/v1 of 2\n\n<p>first<\/p>$/)
  expect(readdirSync(dir).sort()).toEqual(['artifact.json', 'v1.html', 'v1.v1.html'])
})
