import { existsSync, statSync, type Stats } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ExtensionHost, TurnSummary } from '@kothar/extension-api'
import { spaceOf } from './store.ts'

// Files a space's agents made outside create_artifact, listed with its artifacts: today PDFs. Nothing is copied: the
// space's record (<garage>/chats/<space id>/artifacts/files.json) keeps each file's path, the chat that made it and
// when it was first seen, and the list shows a file only while it's still there.
//
// What counts as made by the space, checked after each turn of any of its chats:
// - a path the turn's edit tools named (TurnSummary.files), inside the space's folders, work folder or checkouts;
// - a file in the space's work folder (its checkouts and subagents' own checkouts are inside it) changed since the
//   space was made, and not one git already had as it is: a PDF committed to a repo arrives with its checkout, so
//   it's left out unless it was changed. These are put down to the chat whose turn just ended, which is a guess.
// Never: anything in node_modules or a dot folder (.git, .tmp), or in Kothar's chat folders (the user's uploads).

/** The kinds of file listed, by extension: the label their rows and header show. Only PDFs for now. */
export const FILE_KINDS: Record<string, string> = { '.pdf': 'PDF' }

export type FileArtifact = {
  file: true
  // A stable name from the path, so its row keeps its place: pdf-<hash>.
  slug: string
  title: string
  path: string
  kind: string
  spaceId: string
  chatId?: string
  createdAt: string
  changedAt: string
}

type FileRecord = { path: string; chatId?: string; at: string }
type Saved = { files: FileRecord[]; hidden: string[] }

const RECORD = 'artifacts/files.json'
// How far the work folder is looked through after a turn: deep enough for build output, bounded for huge trees.
const MAX_DEPTH = 12
const MAX_ENTRIES = 50_000
const MAX_FILES = 500

export const kindOf = (path: string) => FILE_KINDS[extname(path).toLowerCase()]
export const fileSlug = (path: string) => `${(extname(path).slice(1) || 'file').toLowerCase()}-${createHash('sha256').update(path).digest('hex').slice(0, 12)}`
export const isFileSlug = (slug: string) => /^[a-z0-9]+-[0-9a-f]{12}$/.test(slug)

const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

function readSaved(host: ExtensionHost, spaceId: string): Saved {
  try {
    const saved = JSON.parse(host.chatStorage(spaceId).read(RECORD) ?? '{}') as Partial<Saved>
    return {
      files: (Array.isArray(saved.files) ? saved.files : []).filter((f) => typeof f?.path === 'string' && typeof f.at === 'string'),
      hidden: (Array.isArray(saved.hidden) ? saved.hidden : []).filter((p): p is string => typeof p === 'string'),
    }
  } catch {
    return { files: [], hidden: [] }
  }
}

// Every path the record has a say on: listed, or taken off the list.
const pathsIn = (saved: Saved) => new Set([...saved.files.map((f) => f.path), ...saved.hidden])

const writeSaved = (host: ExtensionHost, spaceId: string, saved: Saved) =>
  host.chatStorage(spaceId).write(RECORD, `${JSON.stringify(saved, null, 2)}\n`)

/** The files a space made that are still there and not removed from the list, the latest changed first. */
export function filesIn(host: ExtensionHost, spaceId: string): FileArtifact[] {
  const found: FileArtifact[] = []
  for (const record of readSaved(host, spaceId).files) {
    const kind = kindOf(record.path)
    if (!kind) continue
    let changed
    try {
      const info = statSync(record.path)
      if (!info.isFile()) continue
      changed = info.mtime.toISOString()
    } catch {
      continue
    }
    found.push({
      file: true,
      slug: fileSlug(record.path),
      title: basename(record.path),
      path: record.path,
      kind,
      spaceId,
      ...(record.chatId && { chatId: record.chatId }),
      createdAt: record.at,
      changedAt: changed,
    })
  }
  return found.sort((a, b) => b.changedAt.localeCompare(a.changedAt) || a.title.localeCompare(b.title))
}

/** Takes a file off the list (it stays on disk), and keeps it off when it changes again. */
export function hideFile(host: ExtensionHost, file: FileArtifact) {
  const saved = readSaved(host, file.spaceId)
  saved.files = saved.files.filter((f) => f.path !== file.path)
  if (!saved.hidden.includes(file.path)) saved.hidden.push(file.path)
  writeSaved(host, file.spaceId, saved)
}

// Every file of a listed kind under root, skipping node_modules and dot folders, within the bounds.
async function walk(root: string): Promise<string[]> {
  const found: string[] = []
  let seen = 0
  const visit = async (dir: string, depth: number) => {
    if (depth > MAX_DEPTH || seen > MAX_ENTRIES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await visit(path, depth + 1)
      else if (entry.isFile() && kindOf(entry.name)) found.push(path)
    }
  }
  await visit(root, 0)
  return found
}

// The files git has, unchanged, in a checkout, of the listed kinds: relative paths. Nothing if git can't say.
async function committed(host: ExtensionHost, checkout: string): Promise<Set<string> | undefined> {
  const specs = Object.keys(FILE_KINDS).map((ext) => `:(icase)*${ext}`)
  // -t marks each: a file git has is listed, and a changed one again as C (and R when it's gone).
  const { code, stdout } = await host
    .run('git', ['-C', checkout, 'ls-files', '-t', '-c', '-m', '-z', '--', ...specs], { timeoutMs: 15_000 })
    .catch(() => ({ code: 1, stdout: '' }))
  if (code !== 0) return undefined
  const has = new Set<string>()
  const changed = new Set<string>()
  for (const line of stdout.split('\0').filter(Boolean)) (/^[CR] /.test(line) ? changed : has).add(line.slice(2))
  return new Set([...has].filter((p) => !changed.has(p)))
}

// The files git was found to have, by path, with the size and times they had then: git isn't asked about one again until
// it changes, so a turn that made no PDF starts no git at all.
const inGit = new Map<string, string>()
const MAX_IN_GIT = 20_000
const stampOf = (info: Stats) => `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`

/**
 * After a turn of a chat in a space: adds the files of a listed kind that the turn named or that appeared in the
 * space's work folder since the space was made (see the top of this file). Returns whether anything was added.
 */
export async function noteTurnFiles(host: ExtensionHost, turn: Pick<TurnSummary, 'chat' | 'files'>): Promise<boolean> {
  const space = spaceOf(host, turn.chat.id)
  const detail = space && host.space(space.id)
  if (!space || !detail) return false
  const workDir = detail.workDir
  const checkouts = [...detail.checkouts.map((c) => c.path), ...(detail.workerCheckouts ?? []).map((c) => c.path)]
  const places = [...(workDir ? [workDir] : []), ...checkouts, ...detail.folders.map((f) => f.path)]
  // Kothar's chat folders hold the user's uploads and the chats' own files: never listed.
  const chatsDir = dirname(host.chatStorage(space.id).dir)

  const fresh = new Map<string, string | undefined>()
  // Paths the turn's edit tools named.
  for (const raw of turn.files) {
    if (!kindOf(raw)) continue
    const path = isAbsolute(raw) ? resolve(raw) : workDir ? resolve(workDir, raw) : undefined
    if (!path || within(path, chatsDir) || !places.some((p) => within(path, p)) || !existsSync(path)) continue
    fresh.set(path, turn.chat.id)
  }
  // Files made by commands: in the work folder, changed since the space was made, not as git has them.
  const since = Date.parse(space.createdAt)
  const roots = [...(workDir ? [workDir] : []), ...checkouts.filter((c) => !workDir || !within(c, workDir))]
  const scanned = (await Promise.all(roots.map(walk))).flat()
  const gitCache = new Map<string, ReturnType<typeof committed>>()
  // Listed already, or taken off the list: nothing to find out.
  const settled = pathsIn(readSaved(host, space.id))
  for (const path of scanned) {
    if (fresh.has(path) || settled.has(path) || within(path, chatsDir)) continue
    let stamp
    try {
      const info = await stat(path)
      if (info.mtimeMs < since) continue
      stamp = stampOf(info)
    } catch {
      continue
    }
    if (inGit.get(path) === stamp) continue
    const checkout = checkouts.filter((c) => within(path, c)).sort((a, b) => b.length - a.length)[0]
    if (checkout) {
      if (!gitCache.has(checkout)) gitCache.set(checkout, committed(host, checkout))
      if ((await gitCache.get(checkout)!)?.has(relative(checkout, path).split(sep).join('/'))) {
        if (inGit.size >= MAX_IN_GIT) inGit.clear()
        inGit.set(path, stamp)
        continue
      }
    }
    fresh.set(path, turn.chat.id)
  }
  if (!fresh.size) return false

  // Read again after the scan, so two turns ending together don't drop each other's.
  const saved = readSaved(host, space.id)
  const known = pathsIn(saved)
  const at = new Date().toISOString()
  let added = false
  for (const [path, chatId] of fresh) {
    if (known.has(path)) continue
    saved.files.push({ path, ...(chatId && { chatId }), at })
    added = true
  }
  if (!added) return false
  // Gone ones leave the record, and the newest few hundred stay.
  saved.files = saved.files.filter((f) => existsSync(f.path)).slice(-MAX_FILES)
  writeSaved(host, space.id, saved)
  return true
}

/** The file named by a row's value, if the space still lists it. */
export const findFile = (host: ExtensionHost, spaceId: string, slug: string) => filesIn(host, spaceId).find((f) => f.slug === slug)

