import type {
  ChatDetail,
  ChatSummary,
  Extension,
  ExtensionAction,
  ExtensionHost,
  ExtensionListItem,
  ExtensionNoteCardButton,
  ExtensionView,
  TurnSummary,
} from '@kothar/extension-api'
import { diffLines } from './diff.ts'
import { filesIn, hideFile, noteTurnFiles, type FileArtifact } from './files.ts'
import { byCount, byDate, byName, orderOf, saveOrder, sortRows, sortView, type Order } from './list-sort.ts'
import { drawsAsPage, opensInBrowser, previewOf, sourceLanguage } from './preview.ts'
import {
  addVersion,
  artifactsIn,
  contentOf,
  createArtifact,
  extensionOf,
  findArtifact,
  latest,
  MAX_DESCRIPTION,
  MAX_TITLE,
  MIME,
  needSpace,
  pathOf,
  readArtifacts,
  removeArtifact,
  renameArtifact,
  spaceOf,
  TYPE_LABEL,
  TYPES,
  updateArtifact,
  type Artifact,
  type ArtifactType,
  type ArtifactVersion,
  type DamagedArtifact,
} from './store.ts'

// What agents make for the user to look at, use or keep, as Claude's artifacts are: web pages and small apps, React
// components, SVGs, Mermaid diagrams, Markdown documents and code files. Notes are the user's own documents; artifacts
// are what agents build. Every change is a new version, saved in place in the artifact's own file (the version it
// replaced is kept beside it under a name of its own), so the panel, an expanded page and a browser tab all show the
// newest. A space's show in a panel docked beside the chat, which opens by itself when an agent makes or changes one,
// and as a card in the transcript. The library, a popup (⌘⇧A, the Artifacts launcher, or a card), opens on the chat's
// space (a card's: its artifact) and lists any space's. Pages draw in Kothar's sandboxed frame: scripts run, but
// nothing reaches Kothar, its token or the network, unless the space's web switch lets them load from https sites.
// Everything is local: no links to share.
// The same lists also hold the PDFs a space's agents made in its folders (files.ts): referenced where they are, never
// copied, and shown in the window's PDF viewer.

export { applyEdits, MAX_CONTENT_BYTES, slugOf } from './store.ts'
export { diffLines } from './diff.ts'

// Runtime errors a page reports, per version, kept until fixed, dismissed or Kothar restarts.
const MAX_ERRORS_KEPT = 200

// The command that opens a file in the user's default app (a browser, for .html).
export const openerFor = (platform: string, path: string): [string, string[]] =>
  platform === 'darwin' ? ['open', [path]] : platform === 'win32' ? ['cmd', ['/c', 'start', '', path]] : ['xdg-open', [path]]

type Tab = 'preview' | 'code' | 'changes'

// What a view of artifacts shows: an artifact (by space and name) at a version (the latest when absent) and a tab, the
// search. Each chat keeps one for its dock, with list: showing the space's list
// rather than an artifact, and one for its library, with space: the space it's showing (all of them when absent).
type ViewState = {
  open?: { space: string; slug: string }
  version?: number
  tab: Tab
  query: string
  // The last change asked for from this view: of which artifact, to which chat, while its latest version was latest.
  asked?: { key: string; to: string; latest: number; count: number }
}
type DockState = ViewState & { list: boolean }
// picked: the user chose the open one, so a narrow library shows it rather than the list.
type LibraryState = ViewState & { space?: string; picked?: boolean }
// library: expanded from the library, so the page offers the way back to it.
type PageState = ViewState & { library?: boolean }

// What the lists hold: artifacts, and files the space made (a PDF), which have one version, the file as it is now.
// A damaged artifact has nothing but its name and its folder.
type Entry = Artifact | FileArtifact | DamagedArtifact
const isFile = (entry: Entry): entry is FileArtifact => 'file' in entry
const isDamaged = (entry: Entry): entry is DamagedArtifact => 'damaged' in entry
// A damaged one's is unknown, so it's listed last and never opens by itself before a whole one.
const changedAt = (entry: Entry) => (isDamaged(entry) ? '' : isFile(entry) ? entry.changedAt : latest(entry).at)
/** A space's artifacts and the files it made, the latest changed first, damaged ones last. */
const entriesIn = (host: ExtensionHost, spaceId: string): Entry[] => {
  const { artifacts, damaged } = readArtifacts(host, spaceId)
  return [...artifacts, ...filesIn(host, spaceId), ...damaged].sort((a, b) => changedAt(b).localeCompare(changedAt(a)) || a.title.localeCompare(b.title))
}

// The popup a page expands into, filling the window, and the keys of Expand (⌘⇧F, Ctrl+Shift+F elsewhere): the
// Actions entry's, the card's button's, and shown on the header's icon.
const PAGE = 'page'
const LIBRARY = 'library'
export const EXPAND_KEYS = 'Mod+Shift+F'
const keyOf = (artifact: Pick<Entry, 'spaceId' | 'slug'>) => `${artifact.spaceId}/${artifact.slug}`
// A list row renamed in place: { key, text }.
const RENAME_ROW = 'rename-row'
// The open artifact renamed in place from its heading: the new title.
const RENAME_OPEN = 'rename'
// An action on one artifact, whichever is open when it arrives: an agent that makes another one opens it, maybe just as
// the user acts on this one.
const onThis = (name: string, artifact: Pick<Entry, 'spaceId' | 'slug'>) => `${name}@${keyOf(artifact)}`
const errorKey = (artifact: Artifact, n: number) => `${keyOf(artifact)}@${n}`
const isOpen = (state: ViewState, artifact: Entry) => state.open !== undefined && keyOf(artifact) === `${state.open.space}/${state.open.slug}`

/** How long ago, briefly: just now, 5m, 3h, 2d, or the date. */
/** An error's first line, as one plain sentence: the stack under it goes in Details. */
export function plainError(error: string) {
  const first = error.split('\n').find((line) => line.trim())?.trim() ?? 'It stopped with an error'
  return first.replace(/^Uncaught\s+/, '')
}

// Read when a session starts, so they can't follow the Make artifacts setting; they say only when asked, and the
// instructions for When useful widen that (see INSTRUCTIONS).
/** The Ask box's example request: one that fits anything of its kind, whatever the artifact shows. */
const PLACEHOLDER: Record<ArtifactType, string> = {
  html: 'Make the text a little bigger',
  react: 'Make the text a little bigger',
  svg: 'Use softer colors',
  mermaid: 'Lay it out from left to right',
  markdown: 'Make it shorter, with a summary at the top',
  csv: 'Sort it by the first column',
  code: 'Say what to change',
}

// What the lists say before there's anything in them: what artifacts are, then how to get one.
const WHAT = 'Artifacts are things agents make for you to use or keep: pages, small apps, charts, diagrams and documents.'
const HOW = 'Ask in the chat, such as “Make an artifact that explains how this project works”, and it opens here.'

// An artifact whose artifact.json can't be read: what its row and its view say.
const DAMAGED = 'Damaged'
const DAMAGED_TITLE = 'This artifact is damaged'
const DAMAGED_TEXT = 'Kothar can’t read its artifact.json file, so it can’t show it here. Its files are kept as they are, in this folder:'

export const toolDescription = {
  create:
    'Shows the user something in Kothar’s Artifacts panel beside the chat: by default an interactive web page, else a ' +
    'React component, an SVG, a diagram or a document. Use it only when the user asks for an artifact (or for a page, ' +
    'app or diagram they can open), unless your instructions say Artifacts may be made when useful. Otherwise answer in ' +
    'the chat, and put code for a coding task in files. One artifact per thing: for a new version of one you already ' +
    'made, call update_artifact, never create_artifact again (a second artifact with the same title is refused). type: html is the default: one self-contained page the user can click, scroll and type ' +
    'in (controls, tabs, sliders, worked examples), with all CSS and JS inline; the user can expand it to fill the ' +
    'window or open it in a browser. Pick another type only when it clearly fits better: react (one component file ' +
    'whose default export is the app; it can import react, recharts for charts and lucide-react for icons, nothing ' +
    'else; Tailwind classes work), svg (a still picture), mermaid (a plain diagram: its source alone), markdown (a ' +
    'document to read), csv (a table of data, its first row the headers; tabs work too), or code (a file to keep, with ' +
    'language). It runs offline in a sandbox: no fetch or other network, and no external scripts, styles, images or ' +
    'fonts (use inline SVG or data: URLs). Returns its name.',
  update:
    'Saves a new version of an artifact in this space, by name (or title). It keeps the same name and file, so wherever ' +
    'the user has it open shows the new version; the earlier one is kept under its own name. Use this, not ' +
    'create_artifact, for any new version of the same thing. For a small change ' +
    'send edits: exact replacements { old, new }, each old text appearing once in the latest version. Otherwise send ' +
    'the whole new content. change: one short line on what changed. Use it only when the user asks to change an ' +
    'artifact, or for one you were asked to make.',
  list: 'Lists this space’s artifacts: name, title, type, description, latest version and its file.',
  read: 'Reads an artifact’s content, by name (or title): the latest version, or version.',
}

// The Make artifacts setting: only when the user asks (the default), or whenever one would be useful (as before).
// The instructions stay as they were, byte for byte (the Inspector's prompt defaults); which type to make, an
// interactive html page by default, is in create_artifact's description, which every chat with the tool reads.
export const MAKE = { asked: 'asked', useful: 'useful' } as const

export const INSTRUCTIONS = {
  asked:
    'Artifacts: make one with create_artifact only when the user asks for it, such as "make an artifact" or "make me a ' +
    'page I can open", and change one with update_artifact only when they ask you to. Otherwise answer in the chat, and ' +
    'put code for a coding task in files, never in an artifact.',
  useful:
    'Artifacts may be made when useful: when the user wants something to look at, run or keep (a page, app, ' +
    'component, diagram, document or file of more than about 15 lines), make it with create_artifact rather than ' +
    'pasting it into your reply, then say in a line or two what you made. Change it with update_artifact, using edits ' +
    'for small changes. Short answers and snippets stay in the reply.',
}

// Its prompts (Settings → Extensions → Artifacts → Prompts): the instructions for each Make artifacts choice.
export const PROMPTS = {
  asked: 'only-when-asked',
  useful: 'when-useful',
} as const

// One of this extension's prompts as the user left it in Settings (host.prompt), else its default, as with a host
// that has no prompts (a test's).
const promptOf = (host: { prompt?: (id: string) => string } | undefined, id: string, fallback: string) =>
  typeof host?.prompt === 'function' ? host.prompt(id) : fallback

export const instructionsFor = (make: unknown, host?: { prompt?: (id: string) => string }) =>
  make === MAKE.useful ? promptOf(host, PROMPTS.useful, INSTRUCTIONS.useful) : promptOf(host, PROMPTS.asked, INSTRUCTIONS.asked)

// What the space's web switch allows, as html-frame.tsx's frameCsp does: https: joins the sources a page may load
// scripts, styles, images, fonts and media from; connect-src stays 'none'.
const WEB_HINT =
  'Lets artifact previews load scripts, styles, fonts, images and media from https: sites, such as a library from a ' +
  'CDN. They still can’t fetch data or open WebSockets, but each site they load from sees the request, and a page’s ' +
  'script could put data in the addresses it loads.'

const fresh = (): ViewState => ({ tab: 'preview', query: '' })

// The web switch of the chat's own space, named inline, since a switch's setting is always the panel's space.
const webSwitch = (space: string): ExtensionView => ({
  type: 'stack',
  gap: 'tight',
  children: [
    { type: 'switch', setting: 'web', hint: 'Scripts, styles and images from https sites' },
    { type: 'text', text: `Lets ${space}’s artifacts load scripts, styles, fonts and images from https sites, which see each request.`, small: true, tone: 'muted' },
  ],
})

export function createArtifactsExtension({ platform = process.platform }: { platform?: string } = {}): Extension {
  const docks = new Map<string, DockState>()
  const dockOf = (chatId: string) => {
    let state = docks.get(chatId)
    if (!state) docks.set(chatId, (state = { ...fresh(), list: false }))
    return state
  }
  const libraries = new Map<string, LibraryState>()
  // A chat's library opens on its own space (all of them in Home), then where the user left it in that chat.
  const libraryOf = (host: ExtensionHost, chatId: string) => {
    let state = libraries.get(chatId)
    if (!state) libraries.set(chatId, (state = { ...fresh(), ...(spaceOf(host, chatId) && { space: spaceOf(host, chatId)!.id }) }))
    return state
  }
  // What each chat's expanded page shows (the page popup): an artifact at a version.
  const pages = new Map<string, PageState>()
  const pageOf = (chatId: string) => {
    let state = pages.get(chatId)
    if (!state) pages.set(chatId, (state = fresh()))
    return state
  }
  // Errors pages reported, by artifact and version, and the ones sent back to an agent to fix.
  const errors = new Map<string, string>()
  const sent = new Set<string>()
  const keepError = (key: string, error: string) => {
    if (errors.get(key) === error) return false
    errors.delete(key)
    errors.set(key, error)
    for (const old of [...errors.keys()].slice(0, Math.max(0, errors.size - MAX_ERRORS_KEPT))) errors.delete(old)
    return true
  }

  // Every space that can hold artifacts, for the library. Home keeps none, so it isn't one.
  const spaces = (host: ExtensionHost) => host.chats().filter((c) => c.parentId === undefined && c.keepsContext && !c.archived)

  // A made or updated artifact is what the dock opens to, in the chat whose agent made it and in its space, and the
  // dock slides in beside those chats, if the user is looking.
  const showNext = (host: ExtensionHost, chatId: string, artifact: Artifact) => {
    for (const id of new Set([chatId, artifact.spaceId])) {
      const state = dockOf(id)
      Object.assign(state, { open: { space: artifact.spaceId, slug: artifact.slug }, tab: 'preview', list: false })
      delete state.version
    }
    host.refresh()
    for (const id of new Set([chatId, artifact.spaceId])) host.showPanel(id, 'artifacts')
  }

  // A card in the transcript for an artifact at a version: clicking it opens the library popup on that version.
  const noteFor = (host: ExtensionHost, chatId: string, artifact: Artifact, text: string) =>
    host.note(chatId, text, {
      panel: 'library',
      action: { name: 'show', value: { space: artifact.spaceId, slug: artifact.slug, version: latest(artifact).n } },
      card: {
        title: artifact.title,
        badge: badgeOf(artifact),
        detail: `v${latest(artifact).n}`,
        ...(drawsAsPage(artifact) && { buttons: cardButtons(artifact, { space: artifact.spaceId, slug: artifact.slug }) }),
      },
    })

  // An agent made or updated an artifact: it's listed on the turn's changes line too, beside its card, and opens the
  // library on that version as the card does.
  const changedFor = (host: ExtensionHost, chatId: string, artifact: Artifact) => {
    const n = latest(artifact).n
    host.changed?.(chatId, {
      kind: 'artifact',
      label: artifact.title,
      detail: n === 1 ? 'new' : `v${n}`,
      panel: 'library',
      action: { name: 'show', value: { space: artifact.spaceId, slug: artifact.slug, version: n } },
    })
  }

  // A page's Expand (the page popup, filling the window) and Open in browser, as icon buttons: in an artifact's header,
  // and on its card in the chat. A card's open the artifact as it is now, whichever version the card was made for, so an
  // older card never opens a stale page; the card itself still opens the library at its version.
  type At = { space: string; slug: string; version: number }
  const pageButtons = (artifact: Artifact, at: At): ExtensionView[] => [
    ...(drawsAsPage(artifact) ? [{ type: 'button', label: 'Expand', icon: 'maximize', action: { name: 'expand', value: at }, popup: PAGE, keys: EXPAND_KEYS } as ExtensionView] : []),
    ...(opensInBrowser(artifact) ? [{ type: 'button', label: 'Open in browser', icon: 'external', action: { name: 'browser', value: at } } as ExtensionView] : []),
  ]
  const cardButtons = (artifact: Artifact, at: Omit<At, 'version'>): ExtensionNoteCardButton[] => [
    { label: 'Expand', icon: 'maximize', panel: PAGE, action: { name: 'expand', value: at }, keys: EXPAND_KEYS },
    ...(opensInBrowser(artifact) ? [{ label: 'Open in browser', icon: 'external', panel: PAGE, open: false, action: { name: 'browser', value: at } }] : []),
  ]

  const badgeOf = (artifact: Artifact | FileArtifact) =>
    isFile(artifact) ? artifact.kind : artifact.type === 'code' && artifact.language ? artifact.language : TYPE_LABEL[artifact.type]
  const searchText = (a: Entry) => (isDamaged(a) ? `${a.title} damaged` : isFile(a) ? `${a.title} ${a.kind} ${a.path}` : `${a.title} ${a.description} ${a.type} ${a.language ?? ''}`)

  // Artifacts and files in these spaces matching the search, the latest changed first.
  const matching = (host: ExtensionHost, where: { id: string }[], query: string) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return where
      .flatMap((s) => entriesIn(host, s.id))
      .filter((a) => words.every((w) => searchText(a).toLowerCase().includes(w)))
      .sort((a, b) => changedAt(b).localeCompare(changedAt(a)))
  }

  // badge: its type, where the list has room for it (the library's narrow column hasn't; the open one's header says).
  // A file's row says it's a PDF in its detail when there's no badge, since it has no versions to count.
  const itemOf = (artifact: Entry, state: ViewState, detail: string, badge = true): ExtensionListItem => ({
    key: keyOf(artifact),
    label: artifact.title,
    detail: isFile(artifact) && !badge ? [artifact.kind, detail].filter(Boolean).join(' · ') : detail,
    ...(badge && !isDamaged(artifact) && { badges: [{ text: badgeOf(artifact), tone: 'muted' as const }] }),
    selected: isOpen(state, artifact),
    action: { name: 'open', value: { space: artifact.spaceId, slug: artifact.slug } },
    // An artifact renames in place in the list (double-click, F2, or Rename on right-click); a file or a damaged one
    // keeps its name.
    ...(!isFile(artifact) && !isDamaged(artifact) && { rename: { value: artifact.title } }),
  })

  // The dock's list: this space's artifacts, searched. Every space's are in the library.
  const spaceList = (host: ExtensionHost, space: ChatDetail, state: DockState): ExtensionView => {
    const found = matching(host, [space], state.query)
    const empty = state.query.trim()
      ? 'Nothing matches.'
      : `No artifacts in this space yet. ${WHAT} ${HOW} PDFs its agents make show here too.`
    // The internet switch is about artifacts, so it waits for the first one.
    const web: ExtensionView[] = found.length || state.query.trim() ? [{ type: 'divider' }, webSwitch(space.name)] : []
    return {
      type: 'stack',
      gap: 'normal',
      children: [
        // The same path as the library's: All opens every space's artifacts in the library popup.
        {
          type: 'row',
          justify: 'between',
          children: [
            {
              type: 'breadcrumb',
              label: 'Artifact folders',
              items: [{ label: 'All', action: { name: 'all-spaces' }, hint: 'Every space’s artifacts, as folders (⌘⇧A)' }, { label: space.name }],
            },
            ...(state.open ? [{ type: 'button', label: '← Back', variant: 'ghost', action: { name: 'list', value: false }, } as ExtensionView] : []),
          ],
        },
        { type: 'search', key: space.id, value: state.query, placeholder: 'Search this space', action: 'search' },
        { type: 'list', label: 'Artifacts', items: found.map((a) => itemOf(a, state, isDamaged(a) ? DAMAGED : isFile(a) ? host.time.ago(a.changedAt) : `v${latest(a).n} · ${host.time.ago(latest(a).at)}`)), empty, rename: RENAME_ROW },
        ...web,
      ],
    }
  }

  // One artifact: its title and version, the tabs and its Actions, then the preview, its source or what changed. back: the
  // button before the title, if the view has a list to go back to. beside: offer to open it in the dock beside chat.
  const artifactView = (
    host: ExtensionHost,
    chat: ChatDetail,
    artifact: Artifact,
    state: ViewState,
    { back, beside }: { back?: ExtensionView; beside?: boolean },
  ): ExtensionView => {
    const newest = latest(artifact)
    const shown = artifact.versions.find((v) => v.n === state.version) ?? newest
    const index = artifact.versions.indexOf(shown)
    const content = contentOf(artifact, shown.n)
    const before = artifact.versions[index - 1]
    const tab: Tab = state.tab === 'changes' && !before ? 'preview' : artifact.type === 'code' && state.tab === 'code' ? 'preview' : state.tab
    // The artifact's own space says whether its pages may load from the web, wherever it's shown.
    const web = host.spaceValues(artifact.spaceId).web === true
    const ext = extensionOf(artifact)
    const errorAt = errorKey(artifact, shown.n)
    const error = errors.get(errorAt)
    const versionHint = (v: ArtifactVersion) =>
      [v.restored !== undefined ? `Restored from v${v.restored}` : v.change, host.time.agoSentence(v.at)].filter(Boolean).join(' · ')

    // Expand and Open in browser, as icons first in the row: what a page is opened for most, one click away.
    const at = { space: artifact.spaceId, slug: artifact.slug, version: shown.n }
    // The rarer actions, in its Actions list (⌘K) until asked for; Expand is there too, for its keys.
    const more: ExtensionView = {
      type: 'actions',
      label: `Actions for ${artifact.title}`,
      items: [
        ...(drawsAsPage(artifact) ? [{ label: 'Expand', action: { name: 'expand', value: at }, popup: PAGE, keys: EXPAND_KEYS, hint: 'Fill the window' }] : []),
        ...(opensInBrowser(artifact)
          ? [
              {
                label: 'Open in browser',
                action: { name: onThis('browser', artifact) },
                hint: 'There it can reach the web',
              },
            ]
          : []),
        { label: 'Rename', rename: onThis(RENAME_OPEN, artifact) },
        { type: 'divider' as const },
        {
          label: 'Delete',
          action: { name: 'delete', value: keyOf(artifact) },
          danger: true,
          confirm: {
            text: `Delete the artifact “${artifact.title}”?`,
            body: `${artifact.versions.length === 1 ? 'It goes' : `All ${artifact.versions.length} versions go`}, with its files in its space.`,
            ok: 'Delete',
            danger: true,
          },
        },
      ],
    }

    // The title, whole (it wraps, never cut), and the pager only when there's more than one version. Its kind isn't
    // repeated here: the list's row says it (DESIGN.md, worked example).
    const pager: ExtensionView[] =
      artifact.versions.length > 1
        ? [
            {
              type: 'row',
              children: [
                { type: 'button', label: '‹', variant: 'ghost', disabled: index === 0, action: { name: onThis('version', artifact), value: shown.n - 1 }, hint: 'Earlier version' },
                { type: 'text', text: `v${shown.n} of ${newest.n}`, small: true, tone: 'muted', hint: versionHint(shown) },
                {
                  type: 'button',
                  label: '›',
                  variant: 'ghost',
                  disabled: shown === newest,
                  action: { name: onThis('version', artifact), value: artifact.versions[index + 1]?.n ?? newest.n },
                  hint: 'Later version',
                },
              ],
            },
          ]
        : []
    const header: ExtensionView = {
      type: 'stack',
      gap: 'tight',
      children: [
        ...(back ? [{ type: 'row', children: [back] } as ExtensionView] : []),
        {
          type: 'row',
          justify: 'between',
          // Renamed in place: F2 or a double-click on it, or Rename in its Actions.
          children: [{ type: 'heading', text: artifact.title, rename: onThis(RENAME_OPEN, artifact) }, ...pager],
        },
        ...(artifact.description ? [{ type: 'text', text: artifact.description, small: true, tone: 'muted' } as ExtensionView] : []),
      ],
    }

    const tabOptions = [
      { value: 'preview', label: artifact.type === 'code' ? 'Code' : 'Preview' },
      ...(artifact.type === 'code' ? [] : [{ value: 'code', label: 'Code' }]),
      ...(before ? [{ value: 'changes', label: 'Changes', hint: `What changed from v${before.n}` }] : []),
    ]
    const tabs: ExtensionView[] =
      tabOptions.length > 1 ? [{ type: 'segmented', label: 'Show', value: tab, action: 'tab', options: tabOptions }] : []
    const actions: ExtensionView[] = [
      ...pageButtons(artifact, at),
      ...(beside
        ? [
            {
              type: 'button',
              label: 'Open beside chat',
              variant: 'normal',
              action: { name: 'beside', value: { space: artifact.spaceId, slug: artifact.slug } },
              hint: 'Moves it into the panel beside this chat',
            } as ExtensionView,
          ]
        : []),
      { type: 'copy', text: content, label: 'Copy' },
      { type: 'download', text: content, filename: `${artifact.slug}-v${shown.n}.${ext}`, mimeType: MIME[ext] ?? 'text/plain', label: 'Download' },
      // Rename, Delete and the rest, behind Actions, last in the one row of actions rather than on a row of their own.
      more,
    ]

    // Looking back: a line saying so, and a way to make this version the latest again.
    const old: ExtensionView[] =
      shown === newest
        ? []
        : [
            {
              type: 'row',
              justify: 'between',
              children: [
                { type: 'text', text: `An earlier version${shown.change ? `: ${shown.change}` : ''}`, tone: 'warning', small: true },
                {
                  type: 'row',
                  children: [
                    { type: 'button', label: 'Latest', variant: 'ghost', action: { name: onThis('version', artifact), value: newest.n } },
                    {
                      type: 'button',
                      label: 'Restore this version',
                      variant: 'normal',
                      action: { name: onThis('restore', artifact), value: shown.n },
                      hint: `Makes it the latest again, as v${newest.n + 1}; v${newest.n} is kept`,
                    },
                  ],
                },
              ],
            },
          ]

    const problem: ExtensionView[] = error
      ? [
          {
            type: 'card',
            title: sent.has(errorAt) ? 'Sent to the agent to fix' : 'This page hit an error',
            badges: [{ text: `v${shown.n}`, tone: 'muted' }],
            children: [
              { type: 'text', text: plainError(error), small: true },
              { type: 'section', title: 'Details', open: false, children: [{ type: 'code', text: error, maxLines: 12 }] },
              {
                type: 'row',
                children: [
                  ...(sent.has(errorAt)
                    ? []
                    : [
                        {
                          type: 'button',
                          label: 'Fix',
                          variant: 'primary',
                          action: { name: onThis('fix', artifact), value: shown.n },
                          hint: 'Sends the error to its agent',
                        } as ExtensionView,
                      ]),
                  { type: 'button', label: 'Dismiss', variant: 'ghost', action: { name: onThis('dismiss', artifact), value: shown.n } },
                ],
              },
            ],
          },
        ]
      : []

    let body: ExtensionView
    if (tab === 'code') {
      body = { type: 'code', text: content, language: sourceLanguage(artifact), lineNumbers: true, fill: true, maxLines: 20_000 }
    } else if (tab === 'changes' && before) {
      const diff = diffLines(contentOf(artifact, before.n), content)
      body =
        'tooBig' in diff
          ? { type: 'empty', text: 'Too many lines changed to compare here. Download both versions to compare them.' }
          : {
              type: 'stack',
              gap: 'tight',
              children: [
                { type: 'text', text: `v${before.n} → v${shown.n}: ${diff.added} added, ${diff.removed} removed`, small: true, tone: 'muted' },
                diff.text ? { type: 'code', text: diff.text, language: 'diff', fill: true, maxLines: 20_000 } : { type: 'empty', text: 'No changes.' },
              ],
            }
    } else {
      body = previewOf(artifact, content, { web, errors: `error:${keyOf(artifact)}@${shown.n}` })
    }

    const asked = state.asked?.key === keyOf(artifact) && state.asked.latest === newest.n ? state.asked : undefined
    const ask: ExtensionView = {
      type: 'stack',
      gap: 'tight',
      children: [
        {
          type: 'form',
          key: `ask:${keyOf(artifact)}:${asked?.count ?? 0}`,
          fields: [
            {
              name: 'change',
              label: 'Ask for a change',
              placeholder: PLACEHOLDER[artifact.type],
              hint: `Goes to ${host.chat(askTo(host, chat, artifact, shown))?.name ?? 'its chat'}`,
            },
          ],
          submit: { label: 'Ask', action: onThis('ask', artifact) },
        },
        ...(asked
          ? [{ type: 'text', text: `Sent to ${host.chat(asked.to)?.name ?? 'its chat'}. The new version opens here when it's saved.`, small: true, tone: 'muted' } as ExtensionView]
          : []),
      ],
    }

    // The lines that come and go sit in stacks of their own, so the preview keeps its place among the children and its
    // page isn't reloaded when one shows.
    return {
      type: 'stack',
      gap: 'normal',
      children: [
        header,
        // One tab alone (a code file's) needs no switch.
        { type: 'row', justify: 'between', children: [{ type: 'row', children: tabs }, { type: 'row', children: actions }] },
        { type: 'stack', gap: 'normal', children: [...old, ...problem] },
        body,
        ask,
      ],
    }
  }

  // A file the space made (a PDF): its name and kind, where it is, who made it, and the file itself in the window's
  // viewer. It has one version, the file as it is now; Remove takes it off the list and leaves the file alone.
  const fileView = (host: ExtensionHost, file: FileArtifact, { back, beside }: { back?: ExtensionView; beside?: boolean }): ExtensionView => {
    const maker = file.chatId ? host.chat(file.chatId)?.name : undefined
    const more: ExtensionView = {
      type: 'actions',
      label: `Actions for ${file.title}`,
      items: [
        {
          label: 'Remove from Artifacts',
          action: { name: 'delete', value: keyOf(file) },
          danger: true,
          confirm: { text: `Remove “${file.title}” from Artifacts?`, body: 'The file stays where it is.', ok: 'Remove', danger: true },
        },
      ],
    }
    return {
      type: 'stack',
      gap: 'normal',
      children: [
        {
          type: 'row',
          justify: 'between',
          children: [
            { type: 'row', children: [...(back ? [back] : []), { type: 'heading', text: file.title }, { type: 'badge', text: file.kind, tone: 'muted' }] },
            { type: 'row', children: [{ type: 'text', text: [maker && `By ${maker}`, host.time.agoSentence(file.changedAt)].filter(Boolean).join(' · '), small: true, tone: 'muted' }, more] },
          ],
        },
        {
          type: 'row',
          justify: 'between',
          children: [
            { type: 'text', text: file.path, mono: true, small: true, tone: 'muted', copy: true, reveal: true },
            {
              type: 'row',
              children: [
                ...(beside
                  ? [
                      {
                        type: 'button',
                        label: 'Open beside chat',
                        variant: 'normal',
                        action: { name: 'beside', value: { space: file.spaceId, slug: file.slug } },
                        hint: 'Moves it into the panel beside this chat',
                      } as ExtensionView,
                    ]
                  : []),
                { type: 'button', label: 'Open', variant: 'ghost', action: { name: onThis('browser', file) }, hint: 'In your default app' },
              ],
            },
          ],
        },
        { type: 'file', chat: file.spaceId, path: file.path, label: file.title },
      ],
    }
  }

  // A damaged artifact: what's wrong and where its files are. No button here changes them.
  const damagedView = (artifact: DamagedArtifact, { back }: { back?: ExtensionView } = {}): ExtensionView => ({
    type: 'stack',
    gap: 'normal',
    children: [
      { type: 'row', children: [...(back ? [back] : []), { type: 'heading', text: artifact.title }] },
      { type: 'text', text: DAMAGED_TITLE },
      { type: 'text', text: DAMAGED_TEXT, small: true, tone: 'muted' },
      { type: 'text', text: artifact.dir, mono: true, small: true, tone: 'muted', copy: true, reveal: true },
    ],
  })

  // An entry's view: an artifact's, a file's, or a damaged one's.
  const entryView = (host: ExtensionHost, chat: ChatDetail, entry: Entry, state: ViewState, where: { back?: ExtensionView; beside?: boolean }) =>
    isDamaged(entry) ? damagedView(entry, where) : isFile(entry) ? fileView(host, entry, where) : artifactView(host, chat, entry, state, where)

  // The orders the library's side list can be in: the folders at All, and a folder's artifacts (or a search's). Today's
  // is the default.
  const FOLDER_SORTS = [byDate('activity', 'Last activity'), byName(), byCount('count', 'Artifacts'), byDate('created', 'Created')]
  const ARTIFACT_SORTS = [byDate('changed', 'Last changed'), byName(), byDate('created', 'Created')]
  const folderOrder = (host: ExtensionHost): Order => orderOf(host, 'folders', FOLDER_SORTS, { by: 'activity', direction: 'desc' })
  const artifactOrder = (host: ExtensionHost): Order => orderOf(host, 'artifacts', ARTIFACT_SORTS, { by: 'changed', direction: 'desc' })

  // The library: one space's artifacts (the chat's own, at first), or All: every space as a folder, and a search there
  // looks in every space. Beside them, the one open.
  const libraryView = (host: ExtensionHost, chat: ChatDetail): ExtensionView => {
    const library = libraryOf(host, chat.id)
    const all = spaces(host)
    const own = spaceOf(host, chat.id)
    if (library.space && !all.some((s) => s.id === library.space)) {
      if (own && all.some((s) => s.id === own.id)) library.space = own.id
      else delete library.space
    }
    const where = library.space ? all.filter((s) => s.id === library.space) : all
    const names = new Map(all.map((s) => [s.id, s.name]))
    const found = sortRows(matching(host, where, library.query), artifactOrder(host), {
      changed: (a) => changedAt(a),
      name: (a) => a.title,
      created: (a) => (isDamaged(a) ? '' : a.createdAt),
    })
    const searching = library.query.trim() !== ''
    const open = library.open && found.find((a) => isOpen(library, a))
    const artifact = open ?? (searching ? undefined : found[0])
    if (!open) {
      delete library.version
      library.picked = false
      if (artifact) library.open = { space: artifact.spaceId, slug: artifact.slug }
      else delete library.open
    }
    const up: ExtensionAction = { name: 'space', value: null }
    const crumbs: ExtensionView = {
      type: 'breadcrumb',
      label: 'Artifact folders',
      items: library.space ? [{ label: 'All', action: up, hint: 'Every space’s artifacts' }, { label: names.get(library.space) ?? 'This space' }] : [{ label: 'All' }],
      ...(library.space && { up }),
    }
    // All, with nothing searched: each space that has artifacts as a folder (and this one even when empty), this one
    // first whatever the order, by default the one changed last next.
    const folders = (): ExtensionListItem[] =>
      sortRows(
        all
          .map((s) => {
            const own = entriesIn(host, s.id)
            return { s, count: own.length, at: own.reduce((last, a) => (changedAt(a) > last ? changedAt(a) : last), '') }
          })
          .filter((f) => f.count > 0 || f.s.id === own?.id),
        folderOrder(host),
        { activity: (f) => f.at, name: (f) => f.s.name, count: (f) => f.count, created: (f) => host.chat(f.s.id)?.createdAt },
        (f) => f.s.id === own?.id,
      ).map(({ s, count, at }) => ({
        key: s.id,
        label: s.name,
        detail: [`${count} ${count === 1 ? 'artifact' : 'artifacts'}`, at && host.time.ago(at)].filter(Boolean).join(' · '),
        ...(s.id === own?.id && { badges: [{ text: 'This space', tone: 'muted' as const }] }),
        action: { name: 'space', value: s.id },
      }))
    const none = found.length === 0 && !searching
    // Nothing anywhere: the popup is one short text saying what goes here, with nothing to search, sort or switch.
    if (none && !all.some((s) => entriesIn(host, s.id).length > 0)) {
      return { type: 'empty', title: 'No artifacts yet', text: `${WHAT} ${own ? HOW : 'They’re made in spaces: ask in a space’s chat, such as “Make an artifact that explains how this project works”.'}` }
    }
    const web = own && library.space === own.id && !none ? [{ type: 'divider' } as ExtensionView, webSwitch(own.name)] : []
    const atTop = !library.space && !searching
    const side: ExtensionView = {
      type: 'stack',
      gap: 'normal',
      // The library's side list, as every library popup's: path, search, list; the space's internet switch last.
      children: [
        crumbs,
        ...[
              {
                type: 'row',
                children: [
                  {
                    type: 'search',
                    key: library.space ?? 'all',
                    value: library.query,
                    placeholder: library.space ? `Search ${names.get(library.space) ?? 'this space'}` : 'Search all artifacts',
                    action: 'search',
                    submit: 'go',
                    autofocus: true,
                  },
                  atTop ? sortView(FOLDER_SORTS, folderOrder(host), 'sort-folders') : sortView(ARTIFACT_SORTS, artifactOrder(host), 'sort-artifacts'),
                ],
              } as ExtensionView,
              atTop
                ? ({ type: 'list', label: 'Spaces', items: none ? [] : folders() } as ExtensionView)
                : ({
                    type: 'list',
                    label: 'Artifacts',
                    items: found.map((a) => itemOf(a, library, [!library.space && names.get(a.spaceId), isDamaged(a) ? DAMAGED : host.time.ago(changedAt(a))].filter(Boolean).join(' · '), false)),
                    rename: RENAME_ROW,
                    ...(!none && { empty: 'Nothing matches.' }),
                  } as ExtensionView),
            ],
        ...web,
      ],
    }
    if (artifact) return { type: 'split', side, main: entryView(host, chat, artifact, library, { beside: !!own }), open: library.picked === true }
    if (!none) return { type: 'split', side, main: { type: 'empty', text: 'Pick an artifact.' }, open: false }
    // Only a space's own list gets here: at All, something would have been found.
    const main: ExtensionView = {
      type: 'empty',
      title: 'No artifacts in this space yet',
      text: `${WHAT} ${library.space === own?.id ? HOW : 'Ask for one in that space’s chat.'}`,
      action: { type: 'button', label: 'Show all spaces', action: up },
    }
    return { type: 'split', side, main }
  }

  // The page popup: the artifact's title and version on one line, after the way back to the library when it was expanded
  // from there, and Open in browser at its end; then the page, filling the rest of the window.
  const pageView = (host: ExtensionHost, state: PageState | undefined): ExtensionView => {
    const found = state?.open && host.chat(state.open.space) ? entriesIn(host, state.open.space).find((a) => a.slug === state.open!.slug) : undefined
    if (found && isDamaged(found)) return damagedView(found)
    if (!found || isFile(found) || !drawsAsPage(found)) return { type: 'empty', text: 'This artifact is gone.' }
    const shown = found.versions.find((v) => v.n === state!.version) ?? latest(found)
    const at = { space: found.spaceId, slug: found.slug, version: shown.n }
    const browser = opensInBrowser(found) ? [{ type: 'button', label: 'Open in browser', icon: 'external', action: { name: 'browser', value: at } } as ExtensionView] : []
    // Esc closes the page (Kothar's rule for popups); this opens the library again, as it was left.
    const back = state!.library ? [{ type: 'button', label: '← Artifacts', variant: 'ghost', action: { name: 'back' }, popup: LIBRARY } as ExtensionView] : []
    return {
      type: 'stack',
      gap: 'tight',
      children: [
        ...(back.length ? [{ type: 'row', children: back } as ExtensionView] : []),
        {
          type: 'row',
          justify: 'between',
          children: [
            { type: 'row', children: [{ type: 'heading', text: found.title }, ...(found.versions.length > 1 ? [{ type: 'text', text: `v${shown.n}`, small: true, tone: 'muted' } as ExtensionView] : [])] },
            { type: 'row', children: browser },
          ],
        },
        previewOf(found, contentOf(found, shown.n), { web: host.spaceValues(found.spaceId).web === true, errors: `error:${keyOf(found)}@${shown.n}` }),
      ],
    }
  }

  // The chat the Fix goes to: the one that made that version, if it's still there; else the space.
  const fixerOf = (host: ExtensionHost, artifact: Artifact, version: ArtifactVersion) => {
    const maker = version.chatId === undefined ? undefined : host.chat(version.chatId)
    return maker && !maker.archived ? maker.id : artifact.spaceId
  }

  // Where a change asked for from a view goes: the chat it's open in, if that chat is in the artifact's space; else the
  // one that made the version shown.
  const askTo = (host: ExtensionHost, chat: ChatDetail, artifact: Artifact, version: ArtifactVersion) =>
    spaceOf(host, chat.id)?.id === artifact.spaceId && !chat.archived ? chat.id : fixerOf(host, artifact, version)

  const named = (host: ExtensionHost, value: unknown) => {
    const { space, slug } = (value ?? {}) as { space?: unknown; slug?: unknown }
    if (typeof space !== 'string' || typeof slug !== 'string') throw new Error('That artifact is gone')
    if (!host.chat(space)) throw new Error('That artifact’s space is gone')
    const found = entriesIn(host, space).find((a) => a.slug === slug)
    if (!found) throw new Error('That artifact is gone')
    return found
  }
  // An entry that can be read: a damaged one is only looked at, so its files stay as they are.
  const whole = (entry: Entry) => {
    if (isDamaged(entry)) throw new Error(`${entry.title} is damaged. Its files are in ${entry.dir}`)
    return entry
  }
  // An artifact, not a file: what versions, edits and asks work on.
  const madeArtifact = (given: Entry) => {
    const entry = whole(given)
    if (isFile(entry)) throw new Error(`${entry.title} is a file; it has no versions`)
    return entry
  }

  const openIn = (state: ViewState, artifact: Entry, version?: unknown) => {
    Object.assign(state, { open: { space: artifact.spaceId, slug: artifact.slug }, tab: 'preview' })
    if (!isFile(artifact) && !isDamaged(artifact) && typeof version === 'number' && version !== latest(artifact).n && artifact.versions.some((v) => v.n === version)) state.version = version
    else delete state.version
  }

  // What an artifact's view does, in the dock or the library. True when the action was one of these.
  const act = async (host: ExtensionHost, chat: ChatDetail, state: ViewState, sentAction: ExtensionAction): Promise<boolean> => {
    // The artifact the action names (onThis), else the one open.
    const at = sentAction.name.startsWith('error:') ? -1 : sentAction.name.indexOf('@')
    const action: ExtensionAction = at < 0 ? sentAction : { ...sentAction, name: sentAction.name.slice(0, at) }
    const [space, slug] = sentAction.name.slice(at + 1).split('/')
    const entry = () => named(host, at < 0 ? state.open : { space, slug })
    // The version the view shows, when it still shows that artifact.
    const versionOf = (artifact: Entry) => (isOpen(state, artifact) ? state.version : undefined)
    const current = () => madeArtifact(entry())
    const shownOf = (artifact: Artifact, n: unknown) => artifact.versions.find((v) => v.n === Number(n))
    if (action.name.startsWith('error:')) {
      // From a page's frame: error:<space>/<slug>@<version>.
      if (typeof action.value === 'string' && keepError(action.name.slice('error:'.length), action.value)) host.refresh(chat.id)
      return true
    }
    switch (action.name) {
      case 'search':
        state.query = String(action.value ?? '').slice(0, 200)
        return true
      case 'sort-folders':
        saveOrder(host, 'folders', FOLDER_SORTS, action.value)
        return true
      case 'sort-artifacts':
        saveOrder(host, 'artifacts', ARTIFACT_SORTS, action.value)
        return true
      case 'tab':
        state.tab = action.value === 'code' || action.value === 'changes' ? action.value : 'preview'
        return true
      case 'version': {
        const artifact = current()
        const found = shownOf(artifact, action.value)
        if (!found || !isOpen(state, artifact)) return true
        if (found === latest(artifact)) delete state.version
        else state.version = found.n
        return true
      }
      case 'restore': {
        const artifact = current()
        const found = shownOf(artifact, action.value)
        if (!found) throw new Error('That version is gone')
        const restored = addVersion(host, artifact, contentOf(artifact, found.n), { restored: found.n })
        if (isOpen(state, artifact)) delete state.version
        noteFor(host, artifact.spaceId, restored, `Restored v${found.n} as v${latest(restored).n}`)
        host.refresh()
        return true
      }
      // A row renamed in place: { key: '<space>/<slug>', text }. An empty or unchanged name keeps the title.
      case RENAME_ROW: {
        const { key, text } = (action.value ?? {}) as { key?: unknown; text?: unknown }
        const at = typeof key === 'string' ? key.indexOf('/') : -1
        if (typeof key !== 'string') return true
        if (at < 0 || typeof text !== 'string' || !text.trim()) return true
        const artifact = madeArtifact(named(host, { space: key.slice(0, at), slug: key.slice(at + 1) }))
        if (text.trim() === artifact.title) return true
        renameArtifact(host, artifact, text.trim())
        host.refresh()
        return true
      }
      // The open artifact renamed in place from its heading: the new title. An empty or unchanged one keeps it.
      case RENAME_OPEN: {
        const artifact = current()
        const title = typeof action.value === 'string' ? action.value.trim() : ''
        if (!title || title === artifact.title) return true
        renameArtifact(host, artifact, title)
        host.refresh()
        return true
      }
      case 'fix': {
        const artifact = current()
        const found = shownOf(artifact, action.value)
        const key = found && errorKey(artifact, found.n)
        const error = key && errors.get(key)
        if (!found || !key || !error) return true
        const to = fixerOf(host, artifact, found)
        host.send(
          to,
          `The artifact “${artifact.title}” (${artifact.slug}, v${found.n}) hits this error in Kothar’s preview:\n\n` +
            `\`\`\`\n${error}\n\`\`\`\n\nFix it with update_artifact.`,
        )
        sent.add(key)
        return true
      }
      case 'ask': {
        const artifact = current()
        const words = String(((action.value ?? {}) as { change?: unknown }).change ?? '').trim()
        if (!words) throw Object.assign(new Error('Say what to change'), { field: 'change' })
        const newest = latest(artifact)
        const shown = shownOf(artifact, versionOf(artifact)) ?? newest
        const to = askTo(host, chat, artifact, shown)
        host.send(to, askMessage(artifact, shown.n, newest.n, words))
        state.asked = { key: keyOf(artifact), to, latest: newest.n, count: (state.asked?.count ?? 0) + 1 }
        return true
      }
      case 'dismiss': {
        const artifact = current()
        errors.delete(errorKey(artifact, Number(action.value)))
        return true
      }
      case 'browser': {
        // An artifact's version in the browser, or a file in the default app for its kind: the one the action names
        // (a header's or a card's button), else the one open.
        const given = action.value === undefined ? undefined : (action.value as { version?: unknown })
        const open = whole(given ? named(host, given) : entry())
        const version = given ? given.version : versionOf(open)
        const path = isFile(open) ? open.path : pathOf(open, shownOf(open, version)?.n ?? latest(open).n)
        const [command, args] = openerFor(platform, path)
        const { code, stderr } = await host.run(command, args, { timeoutMs: 10_000 })
        if (code !== 0) throw new Error(`Couldn’t open it${isFile(open) ? '' : ' in a browser'}${stderr.trim() ? `: ${stderr.trim()}` : ''}`)
        return true
      }
      case 'expand': {
        // The page popup opens on this artifact at this version (the button opens the popup itself).
        const artifact = named(host, action.value)
        const page = pageOf(chat.id)
        openIn(page, artifact, ((action.value ?? {}) as { version?: unknown }).version)
        page.library = libraries.get(chat.id) === state
        return true
      }
      case 'delete': {
        const [goneSpace, goneSlug] = String(action.value ?? '').split('/')
        const gone = whole(named(host, { space: goneSpace, slug: goneSlug }))
        // A file leaves the list and stays on disk; an artifact goes with its files.
        if (isFile(gone)) hideFile(host, gone)
        else removeArtifact(gone)
        // Wherever it's open, it closes.
        for (const view of [...libraries.values(), ...docks.values()]) {
          if (isOpen(view, gone)) {
            delete view.open
            delete view.version
          }
        }
        // Every chat showing it draws again.
        host.refresh()
        return true
      }
      default:
        return false
    }
  }

  return {
    id: 'artifacts',
    name: 'Artifacts',
    summary: 'Pages, apps and files agents make for you',
    docs: 'https://kothar.sh/docs/extensions/artifacts/',
    description:
      'What agents make for you to look at, use or keep: pages and small apps, React components, SVGs, diagrams, ' +
      'documents and code files. Kept per space with every version, shown beside the chat and in a library (⌘⇧A) ' +
      'that opens on the space you’re in, and run in a sandbox, offline.',
    enabledByDefault: true,
    prompts: [
      { id: PROMPTS.asked, label: 'When to make artifacts (Make artifacts: Only when asked)', text: INSTRUCTIONS.asked, where: 'instructions' },
      { id: PROMPTS.useful, label: 'When to make artifacts (Make artifacts: When useful)', text: INSTRUCTIONS.useful, where: 'instructions' },
    ],
    // Saved as web, its name before; the key stays so saved values carry over.
    settings: [
      {
        key: 'make',
        label: 'Make artifacts',
        description: 'When agents make an artifact: only when you ask for one, or whenever they think one would be useful.',
        type: 'select',
        options: [
          { value: MAKE.asked, label: 'Only when asked' },
          { value: MAKE.useful, label: 'When useful' },
        ],
        default: MAKE.asked,
      },
    ],
    spaceSettings: [{ key: 'web', label: 'Load files from the internet', type: 'boolean', default: false, description: WEB_HINT }],
    instructions: ({ chat, tools }, { host, values }) => (tools && spaceOf(host, chat.id) ? instructionsFor(values.make, host) : undefined),
    tools: [
      {
        name: 'create_artifact',
        description: toolDescription.create,
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1, maxLength: MAX_TITLE },
            type: { type: 'string', enum: [...TYPES] },
            content: { type: 'string', minLength: 1, description: 'The whole artifact: a page, a component file, an SVG, diagram source, Markdown, CSV or code' },
            language: { type: 'string', description: 'For type code: its language, such as python' },
            description: { type: 'string', maxLength: MAX_DESCRIPTION, description: 'One line on what it is' },
          },
          required: ['title', 'type', 'content'],
        },
        offered: () => true,
        run(input, { caller, host }) {
          const artifact = createArtifact(host, caller.id, input)
          noteFor(host, caller.id, artifact, artifact.description || 'Made an artifact')
          changedFor(host, caller.id, artifact)
          showNext(host, caller.id, artifact)
          return listed(artifact)
        },
      },
      {
        name: 'update_artifact',
        description: toolDescription.update,
        inputSchema: {
          type: 'object',
          properties: {
            artifact: { type: 'string', minLength: 1, description: 'Its name, as create_artifact or list_artifacts gave it' },
            edits: {
              type: 'array',
              items: {
                type: 'object',
                properties: { old: { type: 'string', minLength: 1 }, new: { type: 'string' } },
                required: ['old', 'new'],
              },
            },
            content: { type: 'string', minLength: 1, description: 'The whole new content, instead of edits' },
            change: { type: 'string', maxLength: MAX_DESCRIPTION },
          },
          required: ['artifact'],
        },
        offered: () => true,
        run(input, { caller, host }) {
          const artifact = updateArtifact(host, caller.id, input)
          noteFor(host, caller.id, artifact, latest(artifact).change || 'Updated it')
          changedFor(host, caller.id, artifact)
          showNext(host, caller.id, artifact)
          return listed(artifact)
        },
      },
      {
        name: 'list_artifacts',
        description: toolDescription.list,
        inputSchema: { type: 'object', properties: {} },
        offered: () => true,
        run: (_input, { caller, host }) => artifactsIn(host, needSpace(host, caller.id).id).map(listed),
      },
      {
        name: 'read_artifact',
        description: toolDescription.read,
        inputSchema: {
          type: 'object',
          properties: { artifact: { type: 'string', minLength: 1 }, version: { type: 'integer', minimum: 1 } },
          required: ['artifact'],
        },
        offered: () => true,
        run({ artifact: name, version }, { caller, host }) {
          const artifact = findArtifact(artifactsIn(host, needSpace(host, caller.id).id), name)
          const n = version === undefined ? latest(artifact).n : Number(version)
          if (!artifact.versions.some((v) => v.n === n)) throw new Error(`"${artifact.title}" has versions 1 to ${latest(artifact).n}`)
          const kind = artifact.type === 'code' ? `code, ${artifact.language}` : artifact.type
          return `${artifact.title} (${artifact.slug}, ${kind}), v${n} of ${latest(artifact).n}\n\n${contentOf(artifact, n)}`
        },
      },
    ],
    panels: [
      {
        // This space's artifacts, beside the chat. It slides in when an agent makes or changes one.
        id: 'artifacts',
        title: 'Artifacts',
        icon: 'layers',
        placement: 'dock',
        // Not a sidebar tab: an artifact is too much to read there. The library lists them.
        tab: false,
        // Home keeps no files, so it has no artifacts.
        shown: (chat, { host }) => !!spaceOf(host, chat.id),
        render(chat, { host }) {
          const space = spaceOf(host, chat.id)
          if (!space) return { type: 'empty', text: 'Artifacts belong to a space' }
          const state = dockOf(chat.id)
          // The one open (one from another space, opened beside the chat from the library, stays), else this space's
          // newest; one deleted elsewhere falls back the same way.
          const open = state.open && host.chat(state.open.space) ? entriesIn(host, state.open.space).find((a) => a.slug === state.open!.slug) : undefined
          const artifact = open ?? entriesIn(host, space.id)[0]
          if (!open) {
            delete state.version
            if (artifact) state.open = { space: artifact.spaceId, slug: artifact.slug }
            else delete state.open
          }
          if (state.list || !artifact) return spaceList(host, space, state)
          const back: ExtensionView = { type: 'button', label: '← This space', variant: 'ghost', action: { name: 'list', value: true } }
          return entryView(host, chat, artifact, state, { back })
        },
        async onAction(action: ExtensionAction, chat, { host }) {
          const state = dockOf(chat.id)
          if (action.name === 'open') {
            openIn(state, named(host, action.value), ((action.value ?? {}) as { version?: unknown }).version)
            state.list = false
            return
          }
          if (action.name === 'list') {
            state.list = action.value === true
            return
          }
          // The library opens at All, every space as a folder.
          if (action.name === 'all-spaces') {
            libraries.set(chat.id, fresh())
            host.showPanel(chat.id, 'library')
            return
          }
          if (!(await act(host, chat, state, action))) throw new Error(`Unknown action "${action.name}"`)
        },
      },
      {
        // The chat's space's artifacts, or any space's, in a popup over the chat: from the launcher or ⌘⇧A, in any chat.
        id: LIBRARY,
        title: 'Artifacts',
        icon: 'layers',
        placement: 'popup',
        shortcut: 'Mod+Shift+A',
        launcher: true,
        render: (chat, { host }) => libraryView(host, chat),
        // From its launcher or keys: this space's list, not the artifact open last.
        onOpen: (chat) => {
          libraries.delete(chat.id)
        },
        async onAction(action: ExtensionAction, chat, { host }) {
          const library = libraryOf(host, chat.id)
          switch (action.name) {
            case 'open':
              openIn(library, named(host, action.value))
              library.picked = true
              return
            case 'show': {
              // A card in the chat: its artifact at its version, in that artifact's space with the search cleared, so
              // the list beside it holds it.
              const artifact = named(host, action.value)
              openIn(library, artifact, ((action.value ?? {}) as { version?: unknown }).version)
              Object.assign(library, { space: artifact.spaceId, query: '', picked: true })
              return
            }
            case 'go': {
              // Enter in the search: the best match opens.
              const all = spaces(host)
              const first = matching(host, library.space ? all.filter((s) => s.id === library.space) : all, String(action.value ?? ''))[0]
              if (first) {
                openIn(library, first)
                library.picked = true
              }
              return
            }
            case 'space': {
              const id = typeof action.value === 'string' && spaces(host).some((s) => s.id === action.value) ? action.value : undefined
              if (id) library.space = id
              else delete library.space
              // Each place starts with its search empty.
              library.query = ''
              return
            }
            case 'beside': {
              // Into the dock beside this chat, at the version the library shows; the library closes.
              const artifact = named(host, action.value)
              if (!spaceOf(host, chat.id)) throw new Error('Artifacts open beside a chat in a space')
              const dock = dockOf(chat.id)
              openIn(dock, artifact, isOpen(library, artifact) ? library.version : undefined)
              dock.tab = library.tab
              dock.list = false
              host.closePanel(chat.id, 'library')
              host.refresh(chat.id)
              host.showPanel(chat.id, 'artifacts')
              return
            }
          }
          if (!(await act(host, chat, library, action))) throw new Error(`Unknown action "${action.name}"`)
        },
      },
      {
        // One page expanded to fill the window, to use at full size: from Expand on an artifact or its card. Nothing
        // but the page and a line naming it, and from the library the way back there; Esc closes it.
        id: PAGE,
        title: 'Artifact',
        icon: 'layers',
        placement: 'popup',
        size: 'full',
        render: (_chat, { host }) => pageView(host, pages.get(_chat.id)),
        async onAction(action: ExtensionAction, chat, { host }) {
          // Its button opens the library itself (popup).
          if (action.name === 'back') return
          if (!(await act(host, chat, pageOf(chat.id), action))) throw new Error(`Unknown action "${action.name}"`)
        },
      },
    ],
    // PDFs the turn's chat made in its space (files.ts); the lists draw again when one is added.
    async onTurnCompleted(turn: TurnSummary, { host }) {
      if (await noteTurnFiles(host, turn)) host.refresh()
    },
    onChatRemoved(chat: ChatSummary) {
      docks.delete(chat.id)
      libraries.delete(chat.id)
      pages.delete(chat.id)
    },
  }
}

/** The message a change asked for from an artifact's view sends: the user's words, naming the artifact and version. */
export function askMessage(artifact: Pick<Artifact, 'title' | 'slug'>, shown: number, newest: number, words: string) {
  const from = shown === newest ? `v${shown}` : `v${shown}, an earlier version (the latest is v${newest}; read_artifact reads v${shown})`
  return `Change the artifact “${artifact.title}” (${artifact.slug}, ${from}): ${words}\n\nSave it with update_artifact.`
}

const listed = (artifact: Artifact) => ({
  name: artifact.slug,
  title: artifact.title,
  type: artifact.type,
  ...(artifact.language && { language: artifact.language }),
  description: artifact.description,
  version: latest(artifact).n,
  updatedAt: latest(artifact).at,
  path: pathOf(artifact),
})

export default createArtifactsExtension()
