import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { MAX_TABLE_ROWS, parseDelimited, tableView } from './preview.ts'
import { nodeOf, start, texts } from './test-core.ts'

const markdownOf = (content: string) => {
  const node = nodeOf(tableView(content), 'markdown')
  return node?.text ?? ''
}

it('reads quoted cells holding commas, doubled quotes and line breaks', () => {
  expect(parseDelimited('name,note\r\n"Smith, J","said ""hi""\nthen left"\n')).toEqual([
    ['name', 'note'],
    ['Smith, J', 'said "hi"\nthen left'],
  ])
})

it('picks tabs when the header has more tabs than commas, and drops blank lines', () => {
  expect(parseDelimited('city\tpop, est\tyear\nOslo\t709,000\t2023\n\n')).toEqual([
    ['city', 'pop, est', 'year'],
    ['Oslo', '709,000', '2023'],
  ])
})

it('draws a GFM table under a row and column count, numbers aligned right', () => {
  const view = tableView('region,revenue,growth\nNorth,"$1,200",4.5%\nSouth,900,-2%\n')
  expect(texts(view)[0]).toBe('2 rows · 3 columns')
  expect(markdownOf('region,revenue,growth\nNorth,"$1,200",4.5%\nSouth,900,-2%\n').split('\n')).toEqual([
    '| region | revenue | growth |',
    '| --- | ---: | ---: |',
    '| North | \\$1,200 | 4.5% |',
    '| South | 900 | -2% |',
  ])
})

it('keeps cell text literal: no links, emphasis, pipes or math', () => {
  const text = markdownOf('a\n"[x](http://e) *b* | $c$ <i>"\n')
  expect(text).toContain('\\[x\\](http://e) \\*b\\* \\| \\$c\\$ \\<i\\>')
})

it('pads short rows and caps long tables, saying Download has the rest', () => {
  const rows = Array.from({ length: MAX_TABLE_ROWS + 5 }, (_, i) => `${i}`).join('\n')
  const view = tableView(`n,extra\n${rows}`)
  expect(texts(view)[0]).toBe(`${MAX_TABLE_ROWS + 5} rows · 2 columns, the first ${MAX_TABLE_ROWS} shown; Download has them all`)
  const lines = markdownOf(`n,extra\n${rows}`).split('\n')
  expect(lines).toHaveLength(MAX_TABLE_ROWS + 2)
  expect(lines[2]).toBe('| 0 |  |')
})

it('says an empty table is empty', () => {
  expect(tableView('\n\n')).toEqual({ type: 'empty', text: 'This table is empty.' })
})

it('saves a csv artifact as a .csv file and shows it as a table', async () => {
  const { create, tool, panel } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Q3 sales', type: 'csv', content: 'region,revenue\nNorth,1200\n' })
  const view = await panel(app)
  expect(nodeOf(view, 'markdown')?.text).toContain('| North | 1200 |')
  expect(texts(view)).toContain('1 row · 2 columns')
  const listed = await tool(app, 'list_artifacts', {})
  expect(listed.text).toContain('"type":"csv"')
})

it('keeps the file plain CSV on disk', async () => {
  const { create, tool, garage } = await start()
  const app = create('App')
  await tool(app, 'create_artifact', { title: 'Q3 sales', type: 'csv', content: 'region,revenue\nNorth,1200\n' })
  expect(readFileSync(`${garage}/chats/${app}/artifacts/q3-sales/q3-sales.csv`, 'utf8')).toBe('region,revenue\nNorth,1200\n')
})
