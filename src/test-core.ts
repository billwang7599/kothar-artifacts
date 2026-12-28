import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'vitest'
import type { ExtensionView } from '@kothar/extension-api'
import { startCore } from '@kothar/core/main'
import type { Adapter, ClientMessage, CoreMessage, EngineEvent, SessionOptions } from '@kothar/core/shared'
import { sandboxingMachine } from '@kothar/core/test-machine'
import { until as waitUntil } from '@kothar/core/test-wait'
import home from './test-home.ts'
import { createArtifactsExtension } from './index.ts'


const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

export const until = (check: () => boolean) => waitUntil(check, { tries: 600 })

export async function start() {
  const garage = realpathSync(mkdtempSync(join(tmpdir(), 'kothar-av-')))
  const sessions: { options: SessionOptions; prompt?: string; emit: (event: EngineEvent) => void }[] = []
  const held: Adapter = {
    id: 'held',
    kotharMcp: true,
    detect: async () => ({ installed: true, signedIn: true }),
    start(_machine, options, emit) {
      const session: (typeof sessions)[number] = { options, emit }
      sessions.push(session)
      return {
        prompt(text) {
          session.prompt = text
          emit({ type: 'turn.started' })
        },
        interrupt: () => emit({ type: 'turn.completed', error: 'Interrupted' }),
        respond() {},
        close() {},
      }
    },
  }
  // How many finished turns the extension was told of, and is done with.
  const artifacts = createArtifactsExtension()
  const { onTurnCompleted } = artifacts
  const turns = { heard: 0, done: 0 }
  artifacts.onTurnCompleted = async (...args) => {
    turns.heard++
    try {
      await onTurnCompleted!(...args)
    } finally {
      turns.done++
    }
  }
  const env = { KOTHAR_ENGINE: 'held', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const kothar = await startCore({ env, adapters: [held], extensions: [home, artifacts], machine: sandboxingMachine })
  cleanups.push(async () => {
    await kothar.close(true)
    rmSync(garage, { recursive: true, force: true })
  })
  const { core } = kothar
  const messages: CoreMessage[] = []
  core.onMessage((m) => messages.push(m))
  const handle = (message: ClientMessage) => core.handle(message, (m) => messages.push(m))
  const create = (name: string) => {
    handle({ type: 'chat.create', name })
    return core.chats().findLast((c) => c.name === name)!.id
  }
  const tool = async (chatId: string, name: string, args: object = {}) => {
    handle({ type: 'chat.send', chatId, text: 'Go' })
    const options = sessions.at(-1)!.options
    const response = await fetch(`http://127.0.0.1:${kothar.port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${options.kotharMcp!.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const result = JSON.parse(await response.text()).result
    handle({ type: 'chat.interrupt', chatId })
    return { isError: result.isError === true, text: result.content[0].text as string, instructions: options.instructions }
  }
  // A turn that plays events (such as an edit tool call naming a file) and ends; run() does what the turn's commands
  // would, such as writing a file, before it ends. Resolves once the chat is idle and extensions heard of it.
  const turn = async (chatId: string, events: EngineEvent[] = [], run?: () => void) => {
    const seen = sessions.length
    const { heard } = turns
    handle({ type: 'chat.send', chatId, text: 'Go' })
    await until(() => sessions.length > seen && sessions.at(-1)!.prompt !== undefined)
    const session = sessions.at(-1)!
    for (const event of events) session.emit(event)
    run?.()
    session.emit({ type: 'turn.completed' })
    await until(() => core.chats().find((c) => c.id === chatId)?.status === 'idle')
    // onTurnCompleted's look through the work folder is async.
    await until(() => turns.heard > heard && turns.done === turns.heard)
  }
  const views = (chatId: string) => messages.filter((m) => m.type === 'extension.panel' && m.chatId === chatId)
  const panel = async (chatId: string, action?: { name: string; value?: unknown }, id = 'artifacts'): Promise<ExtensionView> => {
    const seen = views(chatId).length
    const where = { chatId, extension: 'artifacts', panel: id }
    handle(action ? ({ type: 'extension.panel.action', ...where, action } as ClientMessage) : { type: 'extension.panel.get', ...where })
    await until(() => views(chatId).length > seen)
    const shown = views(chatId).at(-1)
    if (shown?.type !== 'extension.panel' || !shown.view) throw new Error(shown?.type === 'extension.panel' ? shown.error : 'no view')
    return shown.view
  }
  const library = (chatId: string, action?: { name: string; value?: unknown }) => panel(chatId, action, 'library')
  return { core, garage, sessions, handle, create, tool, turn, panel, library, messages, port: kothar.port, token: kothar.token }
}

// Every node of a view, depth first.
export function nodes(view: ExtensionView): ExtensionView[] {
  const children =
    view.type === 'stack' || view.type === 'row' || view.type === 'card' || view.type === 'section' ? view.children : view.type === 'split' ? [view.side, view.main] : []
  return [view, ...children.flatMap(nodes)]
}
export const nodeOf = <T extends ExtensionView['type']>(view: ExtensionView, type: T) =>
  nodes(view).find((n): n is Extract<ExtensionView, { type: T }> => n.type === type)


// ⋯ menus and Actions lists alike: both hold menu entries.
export const menus = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'menu' || n.type === 'actions' ? [n] : []))
export const menuLabels = (view: ExtensionView) => menus(view).map((m) => m.items.flatMap((i) => ('label' in i ? [i.label] : [])))
// None when there's no list: with no artifacts anywhere, the library is one empty state.
export const listed = (view: ExtensionView) => (nodeOf(view, 'list')?.items ?? []).map((i) => i.label)
export const buttons = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'button' ? [n] : []))
export const button = (view: ExtensionView, label: string) => buttons(view).find((b) => b.label === label)
export const texts = (view: ExtensionView) => nodes(view).flatMap((n) => (n.type === 'text' || n.type === 'heading' || n.type === 'empty' ? [n.text] : []))
