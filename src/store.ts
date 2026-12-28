import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatDetail, ExtensionHost } from '@kothar/extension-api'

// Artifacts as plain files in their space's chat folder, <garage>/chats/<space id>/artifacts/<slug>/:
// - <slug>.<ext>: the latest version, always the same file, overwritten in place by each change, so anything that has it
//   open (a browser tab, after a reload) shows the newest without opening a new file;
// - <slug>.v1.<ext>, <slug>.v2.<ext>…: each earlier version, saved under its own name just before it's replaced;
// - artifact.json: title, type, language, description, versions, and layout.
// The extension says what the content is: .html, .jsx, .md, .svg, .mmd, .csv, or a code file's own. Any of them opens
// outside Kothar. Artifacts from before (v1.<ext>, v2.<ext>…, the latest a new file each time, no layout) move to these
// names the first time they're read; nothing is copied or lost.

export const TYPES = ['html', 'react', 'svg', 'mermaid', 'markdown', 'csv', 'code'] as const
export type ArtifactType = (typeof TYPES)[number]

export const TYPE_LABEL: Record<ArtifactType, string> = {
  html: 'HTML',
  react: 'React',
  svg: 'SVG',
  mermaid: 'Diagram',
  markdown: 'Document',
  csv: 'Table',
  code: 'Code',
}

// chatId: the chat whose agent saved it, so Fix goes back to it. restored: the version it copies.
export type ArtifactVersion = { n: number; at: string; change?: string; chatId?: string; restored?: number }
export type Artifact = {
  slug: string
  title: string
  type: ArtifactType
  // A code artifact's language, lowercase, such as python.
  language?: string
  description: string
  createdAt: string
  // Oldest first; the last is the latest, in the artifact's own file.
  versions: ArtifactVersion[]
  // The space it belongs to, and its folder.
  spaceId: string
  dir: string
}

// One whose artifact.json can't be read as one: listed by its folder's name, and only ever looked at. Nothing here writes
// to its folder, so whatever is left in it can still be saved by hand.
export type DamagedArtifact = { damaged: true; slug: string; title: string; spaceId: string; dir: string }

const DIR = 'artifacts'
const META = 'artifact.json'
// The content of a JSON artifact called "artifact", which before 1.1.1 went to META's own file and was lost.
const CONTENT_BESIDE_META = 'artifact.content.json'
// artifact.json's layout once its files are named as above: the latest at one name, the earlier ones beside it.
const LAYOUT = 'named'
export const MAX_TITLE = 80
export const MAX_DESCRIPTION = 200
// An artifact is one self-contained thing; this keeps a runaway one from filling the disk or the panel.
export const MAX_CONTENT_BYTES = 2_000_000
const MAX_EDITS = 50

export const oneLine = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim()

/** A title as its folder and files have it: letters and digits of any script, dashes between. Latin letters lose their accents. */
export const slugOf = (title: string) => {
  const plain = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return [...plain].slice(0, MAX_SLUG).join('')
}
// In letters, whatever the script: the longest take four bytes each, and a disk's file names end at 255.
const MAX_SLUG = 60

// A code file's extension by its language; anything else is .txt.
const CODE_EXTENSIONS: Record<string, string> = {
  python: 'py',
  py: 'py',
  javascript: 'js',
  js: 'js',
  typescript: 'ts',
  ts: 'ts',
  tsx: 'tsx',
  jsx: 'jsx',
  html: 'html',
  css: 'css',
  json: 'json',
  rust: 'rs',
  go: 'go',
  java: 'java',
  kotlin: 'kt',
  swift: 'swift',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  csharp: 'cs',
  'c#': 'cs',
  ruby: 'rb',
  php: 'php',
  shell: 'sh',
  bash: 'sh',
  sh: 'sh',
  zsh: 'sh',
  sql: 'sql',
  yaml: 'yml',
  yml: 'yml',
  toml: 'toml',
  markdown: 'md',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  scala: 'scala',
  elixir: 'ex',
  haskell: 'hs',
}

export const extensionOf = (artifact: Pick<Artifact, 'type' | 'language'>) =>
  artifact.type === 'code'
    ? (CODE_EXTENSIONS[artifact.language ?? ''] ?? 'txt')
    : { html: 'html', react: 'jsx', svg: 'svg', mermaid: 'mmd', markdown: 'md', csv: 'csv' }[artifact.type]

export const MIME: Record<string, string> = { html: 'text/html', svg: 'image/svg+xml', md: 'text/markdown', json: 'application/json', csv: 'text/csv' }

type Shape = Pick<Artifact, 'slug' | 'type' | 'language' | 'versions'>
/** The file the latest version is always in: <slug>.<ext>, but never the one its details are in. */
export const currentFile = (artifact: Pick<Artifact, 'slug' | 'type' | 'language'>) => {
  const file = `${artifact.slug}.${extensionOf(artifact)}`
  return file === META ? CONTENT_BESIDE_META : file
}
/** An earlier version's own file: <slug>.v<n>.<ext>. */
export const versionFile = (artifact: Pick<Artifact, 'slug' | 'type' | 'language'>, version: number) => `${artifact.slug}.v${version}.${extensionOf(artifact)}`
/** A version's file: the artifact's own file for the latest, else that version's. */
export const fileOf = (artifact: Shape, version: number) => (version === latest(artifact).n ? currentFile(artifact) : versionFile(artifact, version))
export const pathOf = (artifact: Artifact, version = latest(artifact).n) => join(artifact.dir, fileOf(artifact, version))
// Where a version was before the layout: v<n>.<ext>.
const legacyFile = (artifact: Pick<Artifact, 'type' | 'language'>, version: number) => `v${version}.${extensionOf(artifact)}`

/** A chat's space: the top of its chain (workers share their space's artifacts). A chat that keeps no context (Home) has none. */
export function spaceOf(host: ExtensionHost, chatId: string): ChatDetail | undefined {
  let chat = host.chat(chatId)
  for (let i = 0; chat?.parentId !== undefined && i < 32; i++) chat = host.chat(chat.parentId)
  return chat?.keepsContext ? chat : undefined
}

export const needSpace = (host: ExtensionHost, chatId: string) => {
  const space = spaceOf(host, chatId)
  if (!space) throw new Error('Artifacts belong to a space, and this chat keeps none; make it in a space')
  return space
}

const rootOf = (host: ExtensionHost, spaceId: string) => join(host.chatStorage(spaceId).dir, DIR)

const typeOf = (value: unknown): ArtifactType | undefined => (TYPES.includes(value as ArtifactType) ? (value as ArtifactType) : undefined)

// Moves an artifact from before the layout to it: the earlier versions to their own names first, then the latest to the
// artifact's own file. A file is moved only while it's there and its new name is free, so a move cut off halfway picks
// up where it stopped and never puts one version over another (even for a slug such as v1, whose own file is v1.html).
function moveToLayout(dir: string, artifact: Shape) {
  const newest = latest(artifact).n
  const order = [...artifact.versions.filter((v) => v.n !== newest), latest(artifact)]
  for (const { n } of order) {
    const from = join(dir, legacyFile(artifact, n))
    const to = join(dir, fileOf(artifact, n))
    if (from !== to && existsSync(from) && !existsSync(to)) renameSync(from, to)
  }
}

// A JSON artifact called "artifact", saved before 1.1.1: its details went over its content. It still opens, with the content
// where the layout's move left it, else with what its file has now.
function recoverContent(dir: string, artifact: Shape) {
  const to = join(dir, currentFile(artifact))
  if (currentFile(artifact) !== CONTENT_BESIDE_META || existsSync(to)) return
  const left = join(dir, legacyFile(artifact, latest(artifact).n))
  copyFileSync(existsSync(left) ? left : join(dir, META), to)
}

type Meta = Partial<Artifact> & { versions: ArtifactVersion[]; layout?: unknown }

const isVersion = (v: Partial<ArtifactVersion> | null) => typeof v?.n === 'number' && typeof v.at === 'string' && !Number.isNaN(Date.parse(v.at))

// What an artifact.json holds, if it's whole: details with at least one version, each with its number and date.
function parseMeta(text: string): Meta | undefined {
  try {
    const meta = JSON.parse(text) as Meta | null
    return Array.isArray(meta?.versions) && meta.versions.length > 0 && meta.versions.every(isVersion) ? meta : undefined
  } catch {
    return undefined
  }
}

function readMeta(host: ExtensionHost, root: string, slug: string, spaceId: string): Artifact | DamagedArtifact | undefined {
  const dir = join(root, slug)
  try {
    // A folder without one isn't an artifact (yet).
    if (!existsSync(join(dir, META))) return undefined
    const meta = parseMeta(readFileSync(join(dir, META), 'utf8'))
    if (!meta) return { damaged: true, slug, title: slug, spaceId, dir }
    // Artifacts from before types were all HTML pages (with a kind, such as chart, that's no longer shown).
    const type = typeOf(meta.type) ?? 'html'
    const language = type === 'code' && typeof meta.language === 'string' ? meta.language : undefined
    const kind = { type, ...(language && { language }) }
    const moving = meta.layout !== LAYOUT
    const saved = meta.versions
    // Before the layout, a version whose file was gone was left out, and the latest was the last one there: still so. A
    // file already moved by a move cut off halfway counts as there.
    const last = Math.max(...saved.map((v) => v.n))
    const there = (n: number) =>
      [legacyFile(kind, n), versionFile({ slug, ...kind }, n), ...(n === last ? [currentFile({ slug, ...kind })] : [])].some((f) => existsSync(join(dir, f)))
    const listed = saved.filter((v) => !moving || there(v.n)).sort((a, b) => a.n - b.n)
    if (!listed.length) return undefined
    const shape = { slug, ...kind, versions: listed }
    const artifact: Artifact = {
      ...shape,
      title: oneLine(meta.title) || slug,
      description: oneLine(meta.description),
      createdAt: String(meta.createdAt ?? listed[0]!.at),
      spaceId,
      dir,
    }
    if (moving) {
      moveToLayout(dir, shape)
      writeMeta(host, artifact)
    } else recoverContent(dir, shape)
    const versions = listed.filter((v) => existsSync(join(dir, fileOf(shape, v.n))))
    // The latest's file is missing: nothing to show as it, so it isn't listed (as before, when no file was there).
    if (!versions.length || versions.at(-1) !== listed.at(-1)) return undefined
    return { ...artifact, versions }
  } catch {
    return undefined
  }
}

export const latest = (artifact: Pick<Artifact, 'versions'>) => artifact.versions.at(-1)!

/** A space's artifacts, the latest changed first, and apart from them the damaged ones, by name. */
export function readArtifacts(host: ExtensionHost, spaceId: string): { artifacts: Artifact[]; damaged: DamagedArtifact[] } {
  const root = rootOf(host, spaceId)
  if (!existsSync(root)) return { artifacts: [], damaged: [] }
  const all = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .flatMap((entry) => readMeta(host, root, entry.name, spaceId) ?? [])
  return {
    artifacts: all
      .filter((a): a is Artifact => !('damaged' in a))
      .sort((a, b) => latest(b).at.localeCompare(latest(a).at) || a.title.localeCompare(b.title)),
    damaged: all.filter((a): a is DamagedArtifact => 'damaged' in a).sort((a, b) => a.title.localeCompare(b.title)),
  }
}

/** A space's artifacts, the latest changed first. */
export const artifactsIn = (host: ExtensionHost, spaceId: string) => readArtifacts(host, spaceId).artifacts

export const contentOf = (artifact: Artifact, version = latest(artifact).n) => readFileSync(pathOf(artifact, version), 'utf8')

function writeMeta(host: ExtensionHost, artifact: Artifact) {
  const { title, type, language, description, createdAt, versions } = artifact
  const meta = { title, type, ...(language && { language }), description, createdAt, versions, layout: LAYOUT }
  host.chatStorage(artifact.spaceId).write(`${DIR}/${artifact.slug}/${META}`, `${JSON.stringify(meta, null, 2)}\n`)
}

const checkContent = (content: unknown) => {
  if (typeof content !== 'string' || !content.trim()) throw new Error('An artifact needs its content')
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw new Error(`An artifact is at most ${MAX_CONTENT_BYTES / 1_000_000} MB`)
  return content
}

export const checkTitle = (input: unknown) => {
  const title = oneLine(input)
  if (!title) throw new Error('An artifact needs a title')
  if (title.length > MAX_TITLE) throw new Error(`An artifact's title is at most ${MAX_TITLE} characters`)
  return title
}

/** The artifact a tool names, by its name (slug) or its title, letter case aside. */
export function findArtifact(artifacts: Artifact[], name: unknown): Artifact {
  const wanted = oneLine(name).toLowerCase()
  const bySlug = artifacts.find((a) => a.slug === wanted)
  if (bySlug) return bySlug
  // Titles can repeat; a title that more than one has is refused rather than guessed.
  const titled = artifacts.filter((a) => a.title.toLowerCase() === wanted)
  if (titled.length > 1) throw new Error(`${titled.length} artifacts are titled "${oneLine(name)}": name one of ${titled.map((a) => a.slug).sort().join(', ')}`)
  const found = titled[0] ?? artifacts.find((a) => a.slug === slugOf(wanted))
  if (!found) throw new Error(`No artifact "${oneLine(name)}" in this space; list_artifacts lists them`)
  return found
}

export type CreateInput = { title?: unknown; type?: unknown; content?: unknown; html?: unknown; language?: unknown; description?: unknown }

export function createArtifact(host: ExtensionHost, chatId: string, input: CreateInput, now = new Date()): Artifact {
  const space = needSpace(host, chatId)
  const title = checkTitle(input.title)
  const description = oneLine(input.description)
  if (description.length > MAX_DESCRIPTION) throw new Error(`An artifact's description is one line of at most ${MAX_DESCRIPTION} characters`)
  // html: the content's name when every artifact was a page.
  const content = checkContent(input.content ?? input.html)
  const type = input.type === undefined ? 'html' : typeOf(oneLine(input.type).toLowerCase())
  if (!type) throw new Error(`An artifact's type is one of ${TYPES.join(', ')}`)
  const language = type === 'code' ? oneLine(input.language).toLowerCase().slice(0, 30) || 'text' : undefined
  // A second artifact with the same title is nearly always a new version of the first made the wrong way, which leaves
  // the user opening a new artifact for each one: it's refused, naming update_artifact. (A rename can still give two
  // the same title; each has a folder of its own.)
  const existing = artifactsIn(host, space.id)
  const same = existing.find((a) => a.title.toLowerCase() === title.toLowerCase())
  if (same) {
    throw new Error(
      `This space already has an artifact titled "${same.title}" (${same.slug}). For a new version of it, use update_artifact ` +
        'with that name: it keeps the same name and file, and the old version is kept. For a different artifact, give it a different title.',
    )
  }
  const taken = new Set(existing.map((a) => a.slug))
  const root = rootOf(host, space.id)
  const base = slugOf(title) || 'artifact'
  let slug = base
  for (let i = 2; taken.has(slug) || existsSync(join(root, slug)); i++) slug = `${base}-${i}`
  const at = now.toISOString()
  const artifact: Artifact = {
    slug,
    title,
    type,
    ...(language && { language }),
    description,
    createdAt: at,
    versions: [{ n: 1, at, chatId }],
    spaceId: space.id,
    dir: join(root, slug),
  }
  host.chatStorage(space.id).write(`${DIR}/${slug}/${currentFile(artifact)}`, content)
  writeMeta(host, artifact)
  return artifact
}

export type Edit = { old?: unknown; new?: unknown }

/** The content with each edit's old text, found exactly once, replaced by its new text, in order. */
export function applyEdits(content: string, edits: unknown): string {
  if (!Array.isArray(edits) || !edits.length) throw new Error('edits is a list of { old, new } replacements')
  if (edits.length > MAX_EDITS) throw new Error(`At most ${MAX_EDITS} edits at once; send the whole content instead`)
  return (edits as Edit[]).reduce((text, edit, i) => {
    const before = edit?.old
    const after = edit?.new ?? ''
    if (typeof before !== 'string' || !before) throw new Error(`Edit ${i + 1} needs its old text`)
    if (typeof after !== 'string') throw new Error(`Edit ${i + 1}’s new text must be text`)
    const at = text.indexOf(before)
    if (at < 0) throw new Error(`Edit ${i + 1}’s old text isn’t in the artifact; read_artifact shows it as it is`)
    if (text.indexOf(before, at + 1) >= 0) throw new Error(`Edit ${i + 1}’s old text appears more than once; include more around it`)
    return text.slice(0, at) + after + text.slice(at + before.length)
  }, content)
}

/**
 * Saves content as the artifact's next version, in the artifact's own file: the version it replaces is saved first under
 * its own name (<slug>.v<n>.<ext>), then the file is overwritten in place, so wherever it's open it shows the new one.
 */
export function addVersion(
  host: ExtensionHost,
  artifact: Artifact,
  content: unknown,
  version: Omit<ArtifactVersion, 'n' | 'at' | 'change'> & { change?: unknown },
  now = new Date(),
): Artifact {
  const checked = checkContent(content)
  const previous = latest(artifact).n
  const n = previous + 1
  const change = oneLine(version.change).slice(0, MAX_DESCRIPTION)
  const storage = host.chatStorage(artifact.spaceId)
  storage.write(`${DIR}/${artifact.slug}/${versionFile(artifact, previous)}`, contentOf(artifact, previous))
  storage.write(`${DIR}/${artifact.slug}/${currentFile(artifact)}`, checked)
  const entry: ArtifactVersion = {
    n,
    at: now.toISOString(),
    ...(change && { change }),
    ...(version.chatId && { chatId: version.chatId }),
    ...(version.restored !== undefined && { restored: version.restored }),
  }
  const updated = { ...artifact, versions: [...artifact.versions, entry] }
  writeMeta(host, updated)
  return updated
}

export type UpdateInput = { artifact?: unknown; content?: unknown; html?: unknown; edits?: unknown; change?: unknown }

export function updateArtifact(host: ExtensionHost, chatId: string, input: UpdateInput, now = new Date()): Artifact {
  const space = needSpace(host, chatId)
  const artifact = findArtifact(artifactsIn(host, space.id), input.artifact)
  const whole = input.content ?? input.html
  if (whole !== undefined && input.edits !== undefined) throw new Error('Send either content or edits, not both')
  const content = whole ?? applyEdits(contentOf(artifact), input.edits)
  if (content === contentOf(artifact)) throw new Error('That is the same as its latest version; nothing to save')
  return addVersion(host, artifact, content, { change: input.change, chatId }, now)
}

export function renameArtifact(host: ExtensionHost, artifact: Artifact, title: unknown): Artifact {
  const renamed = { ...artifact, title: checkTitle(title) }
  writeMeta(host, renamed)
  return renamed
}

export function removeArtifact(artifact: Artifact) {
  rmSync(artifact.dir, { recursive: true, force: true })
}
