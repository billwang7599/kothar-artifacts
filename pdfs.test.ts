import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import type { EngineEvent } from '@kothar/core/shared'
import { button, listed, menus, nodeOf, nodes, start, texts } from './test-core.ts'

// PDFs a space's agents made show in its Artifacts lists with the artifacts, and open in the same views.

const PDF = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n'
const edit = (path: string, id = 't1'): EngineEvent[] => [
  { type: 'tool.started', toolId: id, name: 'Write', kind: 'edit', summary: path, input: { file_path: path }, path },
  { type: 'tool.completed', toolId: id, output: 'ok', isError: false },
]
const write = (path: string, text = PDF) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

const elsewhere: string[] = []
afterEach(() => {
  for (const dir of elsewhere.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function space(name = 'Report') {
  const t = await start()
  const id = t.create(name)
  // The first turn picks the space's work folder.
  await t.turn(id)
  const workDir = t.core.chats().find((c) => c.id === id)!.workDir!
  expect(existsSync(workDir)).toBe(true)
  return { ...t, id, workDir }
}

const rows = (view: ExtensionView) => nodeOf(view, 'list')!.items

it('lists a PDF an edit tool wrote, and opens it in the file view with its path and maker', async () => {
  const { id, workDir, turn, library, panel } = await space()
  const path = join(workDir, 'out', 'report.pdf')
  await turn(id, edit(path), () => write(path))

  let view = await library(id)
  expect(listed(view)).toEqual(['report.pdf'])
  expect(rows(view)[0]).toMatchObject({ detail: 'PDF · just now' })
  // A row that opens something has no hover text: its path is in the file view it opens.
  expect(rows(view)[0]!.hint).toBeUndefined()
  view = await library(id, rows(view)[0]!.action!)
  expect(nodeOf(view, 'file')).toMatchObject({ type: 'file', chat: id, path, label: 'report.pdf' })
  expect(nodeOf(view, 'badge')).toMatchObject({ text: 'PDF' })
  expect(texts(view)).toContain(path)
  expect(texts(view).some((t) => t.startsWith('By Report'))).toBe(true)
  expect(button(view, 'Open')).toBeDefined()
  expect(button(view, 'Open beside chat')).toBeDefined()
  // No versions, edits or asks for a file.
  expect(nodes(view).some((n) => n.type === 'form')).toBe(false)

  // The dock beside the chat lists it too, with its kind.
  view = await panel(id, { name: 'list', value: true })
  expect(rows(view).map((r) => [r.label, r.badges?.[0]?.text])).toEqual([['report.pdf', 'PDF']])
})

it('lists a PDF a command made in the work folder, put down to the chat whose turn it was', async () => {
  const { id, workDir, turn, library } = await space()
  const path = join(workDir, 'build', 'paper.pdf')
  await turn(id, [], () => write(path))
  const view = await library(id)
  expect(listed(view)).toEqual(['paper.pdf'])
  expect(texts(view).some((t) => t.startsWith('By Report'))).toBe(true)
})

it('leaves out node_modules, dot folders, uploads, other kinds and PDFs outside the space', async () => {
  const { id, workDir, garage, turn, library } = await space()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-pdf-out-')))
  elsewhere.push(outside)
  const upload = join(garage, 'chats', id, 'attachments', 'upload.pdf')
  const named = [join(outside, 'mine.pdf'), upload, join(workDir, 'notes.txt')]
  await turn(id, named.flatMap((p, i) => edit(p, `t${i}`)), () => {
    for (const p of named) write(p)
    write(join(workDir, 'node_modules', 'pkg', 'doc.pdf'))
    write(join(workDir, '.tmp', 'scratch.pdf'))
    write(join(workDir, '.git', 'x.pdf'))
  })
  const view = await library(id)
  expect(listed(view)).toEqual([])
  expect(texts(view)).toContain('Ask an agent in this space for a page, app, chart, diagram or document.')
})

it('leaves out a PDF git already had in a checkout, and lists one changed or made there', async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-pdf-repo-')))
  elsewhere.push(repo)
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  write(join(repo, 'docs', 'old.pdf'))
  write(join(repo, 'docs', 'edited.pdf'))
  git('add', '.')
  git('commit', '-q', '-m', 'docs')
  const t = await start()
  // A checkout: a new install edits git folders in place.
  t.handle({ type: 'gitMode.set', mode: 'worktree' })
  t.handle({ type: 'chat.create', name: 'Repo', folders: [repo] })
  const id = t.core.chats().findLast((c) => c.name === 'Repo')!.id
  await t.turn(id)
  const checkout = Object.values(t.core.chats().find((c) => c.id === id)!.worktrees ?? {})[0]?.path
  expect(checkout && existsSync(join(checkout, 'docs', 'old.pdf'))).toBe(true)
  await t.turn(id, [], () => {
    write(join(checkout!, 'docs', 'edited.pdf'), `${PDF}% changed\n`)
    write(join(checkout!, 'docs', 'new.pdf'))
  })
  expect(listed(await t.library(id)).sort()).toEqual(['edited.pdf', 'new.pdf'])
})

it('drops a deleted PDF, and Remove takes one off the list but leaves the file', async () => {
  const { id, workDir, turn, library } = await space()
  const gone = join(workDir, 'gone.pdf')
  const kept = join(workDir, 'kept.pdf')
  await turn(id, [...edit(gone, 'a'), ...edit(kept, 'b')], () => {
    write(gone)
    write(kept)
  })
  expect(listed(await library(id)).sort()).toEqual(['gone.pdf', 'kept.pdf'])
  rmSync(gone)
  let view = await library(id)
  expect(listed(view)).toEqual(['kept.pdf'])

  const slug = (rows(view)[0]!.action!.value as { slug: string }).slug
  view = await library(id, { name: 'open', value: { space: id, slug } })
  expect(menus(view).flatMap((m) => m.items.flatMap((i) => ('label' in i ? [i.label] : [])))).toContain('Remove from Artifacts')
  view = await library(id, { name: 'delete', value: `${id}/${slug}` })
  expect(listed(view)).toEqual([])
  expect(existsSync(kept)).toBe(true)
  // Made again by a later turn, it stays off.
  await turn(id, edit(kept), () => write(kept, `${PDF}% again\n`))
  expect(listed(await library(id))).toEqual([])
})

it('searches and sorts PDFs with the artifacts', async () => {
  const { id, workDir, turn, tool, library } = await space()
  await tool(id, 'create_artifact', { title: 'Zebra', type: 'markdown', content: '# Z' })
  // real-time: spaces out created and changed times, which the sort reads
  await new Promise((r) => setTimeout(r, 20))
  const path = join(workDir, 'apple.pdf')
  await turn(id, edit(path), () => write(path))

  let view = await library(id)
  expect(listed(view)).toEqual(['apple.pdf', 'Zebra'])
  view = await library(id, { name: 'sort-artifacts', value: { by: 'name', direction: 'desc' } })
  expect(listed(view)).toEqual(['Zebra', 'apple.pdf'])
  view = await library(id, { name: 'search', value: 'apple' })
  expect(listed(view)).toEqual(['apple.pdf'])
  view = await library(id, { name: 'search', value: 'pdf' })
  expect(listed(view)).toEqual(['apple.pdf'])
  // At All, the space's folder counts it.
  view = await library(id, { name: 'space', value: null })
  expect(rows(view)[0]).toMatchObject({ label: 'Report', detail: expect.stringMatching(/^2 artifacts/) })
})

it('serves a PDF from the space’s places only, with the token', async () => {
  const { id, workDir, turn, port, token } = await space()
  const inside = join(workDir, 'r.pdf')
  await turn(id, edit(inside), () => {
    write(inside)
    write(join(workDir, 'r.txt'), 'text')
  })
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-pdf-out-')))
  elsewhere.push(outside)
  write(join(outside, 'secret.pdf'))
  const get = (path: string, key = token) =>
    fetch(`http://127.0.0.1:${port}/chats/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}&token=${encodeURIComponent(key)}`)

  const ok = await get(inside)
  expect(ok.status).toBe(200)
  expect(ok.headers.get('content-type')).toBe('application/pdf')
  expect(ok.headers.get('content-security-policy')).toBe('sandbox')
  expect(await ok.text()).toBe(PDF)
  expect((await get(join(outside, 'secret.pdf'))).status).toBe(404)
  expect((await get(join(workDir, '..', '..', 'outside.pdf'))).status).toBe(404)
  expect((await get(join(workDir, 'r.txt'))).status).toBe(415)
  expect((await get(inside, 'wrong')).status).toBe(401)
})
