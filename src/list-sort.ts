// The order a library popup's side list is in, as its sort control (the 'sort' view) picks it: by what, and which way.
// Research, Notes and Artifacts each carry this same file (extensions don't import from one another);
// extensions/list-sort.test.ts keeps the copies the same.
import type { ExtensionHost, ExtensionView } from '@kothar/extension-api'

export type Direction = 'asc' | 'desc'
export type Order = { by: string; direction: Direction }
export type SortOption = Extract<ExtensionView, { type: 'sort' }>['options'][number]

// Where the choices are kept, in the extension's own storage (a dot file, so a notes folder opened as a vault skips it),
// one per list (such as 'folders' and 'items').
export const SORT_FILE = '.list-sort.json'

// The usual options, for a list to pick from: a date, a name, a count.
export const byDate = (value: string, label: string): SortOption => ({ value, label, asc: 'Oldest first', desc: 'Newest first', first: 'desc' })
export const byName = (value = 'name', label = 'Name'): SortOption => ({ value, label, asc: 'A to Z', desc: 'Z to A', first: 'asc' })
export const byCount = (value: string, label: string): SortOption => ({ value, label, asc: 'Fewest first', desc: 'Most first', first: 'desc' })

const saved = (host: ExtensionHost): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(host.storage.read(SORT_FILE) ?? '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The order picked for the list, or fallback (today's order) until one is picked or if the one saved went. */
export function orderOf(host: ExtensionHost, list: string, options: SortOption[], fallback: Order): Order {
  const order = saved(host)[list] as Partial<Order> | undefined
  const known = options.some((o) => o.value === order?.by) && (order?.direction === 'asc' || order?.direction === 'desc')
  return known ? { by: order!.by!, direction: order!.direction! } : fallback
}

/** Keeps the order the control sent for the list; anything else is ignored. */
export function saveOrder(host: ExtensionHost, list: string, options: SortOption[], value: unknown) {
  const v = value as Partial<Order> | null
  if (!v || !options.some((o) => o.value === v.by) || (v.direction !== 'asc' && v.direction !== 'desc')) return
  host.storage.write(SORT_FILE, `${JSON.stringify({ ...saved(host), [list]: { by: v.by, direction: v.direction } })}\n`)
}

/** The sort view for the list, sending action. */
export const sortView = (options: SortOption[], order: Order, action: string): ExtensionView => ({
  type: 'sort',
  value: order.by,
  direction: order.direction,
  action,
  options,
})

type Key = string | number | undefined

/**
 * rows in the order picked: by keys[order.by], names compared as people read them (case aside, 2 before 10). A row
 * with nothing to sort by (no runs yet, say) goes last either way; ties keep the order rows came in. Rows lead()
 * picks (such as "This space") stay on top, in their own order.
 */
export function sortRows<T>(rows: T[], order: Order, keys: Record<string, (row: T) => Key>, lead?: (row: T) => boolean): T[] {
  const key = keys[order.by]
  if (!key) return rows
  const sign = order.direction === 'asc' ? 1 : -1
  const empty = (k: Key) => k === undefined || k === ''
  const sorted = rows
    .filter((row) => !lead?.(row))
    .map((row, i) => ({ row, i, k: key(row) }))
    .sort((a, b) => {
      if (empty(a.k) || empty(b.k)) return empty(a.k) === empty(b.k) ? a.i - b.i : empty(a.k) ? 1 : -1
      const c =
        typeof a.k === 'number' && typeof b.k === 'number'
          ? a.k - b.k
          : String(a.k).localeCompare(String(b.k), undefined, { sensitivity: 'base', numeric: true })
      return c * sign || a.i - b.i
    })
    .map((s) => s.row)
  return lead ? [...rows.filter(lead), ...sorted] : sorted
}
