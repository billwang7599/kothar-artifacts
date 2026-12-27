import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { ExtensionHost, TurnSummary } from '@kothar/extension-api'
import { filesIn, hideFile, noteTurnFiles } from './files.ts'

// How often a turn's look for PDFs starts git: once per checkout with a PDF nobody has judged yet, and then not again.

const write = (path: string, text = 'pdf') => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function setup(checkouts: number) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-artifacts-files-')))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const workDir = join(dir, 'work')
  const paths = Array.from({ length: checkouts }, (_, i) => join(workDir, `tree-${i}`))
  for (const path of paths) {
    const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
    for (const name of ['manual.pdf', 'Größe – 2.PDF', 'gone.pdf']) write(join(path, 'docs', name))
    git('init', '-q')
    git('add', '.')
    git('commit', '-qm', 'docs')
  }
  const chat = { id: 'space', keepsContext: true, createdAt: '2020-01-01T00:00:00.000Z' }
  const store = join(dir, 'chats', 'space')
  let runs = 0
  const host = {
    chat: () => chat,
    space: () => ({ workDir, checkouts: paths.map((path) => ({ path })), folders: [] }),
    chatStorage: () => ({
      dir: store,
      read: (name: string) => {
        try {
          return readFileSync(join(store, name), 'utf8')
        } catch {
          return undefined
        }
      },
      write: (name: string, text: string) => write(join(store, name), text),
    }),
    async run(command: string, args: string[]) {
      runs++
      return { code: 0, stderr: '', stdout: execFileSync(command, args, { encoding: 'utf8' }) }
    },
  } as unknown as ExtensionHost
  const turn = async () => {
    runs = 0
    const added = await noteTurnFiles(host, { chat, files: [] } as unknown as TurnSummary)
    return { added, runs }
  }
  const listed = () => filesIn(host, 'space').map((f) => f.path).sort()
  return { host, paths, turn, listed }
}

it('asks git once per worktree about the PDFs it came with, then not again', async () => {
  const t = setup(6)
  expect(await t.turn()).toEqual({ added: false, runs: 6 })
  expect(await t.turn()).toEqual({ added: false, runs: 0 })
  expect(t.listed()).toEqual([])
})

it('asks again only where a PDF is new or changed, and lists it once', async () => {
  const t = setup(3)
  await t.turn()
  const changed = join(t.paths[0]!, 'docs', 'manual.pdf')
  const made = join(t.paths[1]!, 'out', 'new.pdf')
  write(changed, 'changed')
  write(made)
  rmSync(join(t.paths[1]!, 'docs', 'gone.pdf'))
  expect(await t.turn()).toEqual({ added: true, runs: 2 })
  expect(t.listed()).toEqual([changed, made].sort())
  expect(await t.turn()).toEqual({ added: false, runs: 0 })
  // One taken off the list, then made again, stays off without asking.
  hideFile(t.host, filesIn(t.host, 'space').find((f) => f.path === made)!)
  write(made, 'made again')
  expect(await t.turn()).toEqual({ added: false, runs: 0 })
  expect(t.listed()).toEqual([changed])
})
