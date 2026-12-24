/**
 * Minimal in-memory stand-in for a Supabase client, for route and helper
 * tests. Unlike a chain of `vi.fn(() => builder)` stubs it actually applies
 * the filters the code under test asks for, so a query that forgets a filter
 * (wrong tenant, wrong status, wrong item) returns the wrong rows and the test
 * fails. Test-only: never import this from application code.
 */
type Row = Record<string, unknown>
type Filter = (row: Row) => boolean

export type FakeWrite = {
  table: string
  op: 'insert' | 'update'
  values: Row
  /** ids of the rows an update matched */
  matched?: unknown[]
}

export type FakeSupabase = ReturnType<typeof createFakeSupabase>

export function createFakeSupabase(
  initial: Record<string, Row[]> = {},
  options: { errors?: Record<string, string> } = {},
) {
  const tables: Record<string, Row[]> = {}
  for (const [name, rows] of Object.entries(initial)) {
    tables[name] = rows.map((row) => ({ ...row }))
  }
  const writes: FakeWrite[] = []
  const queried: string[] = []
  let nextId = 1

  function from(table: string) {
    queried.push(table)
    if (!tables[table]) tables[table] = []

    const filters: Filter[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let payload: Row | Row[] | null = null
    let countOnly = false
    let wantCount = false
    let limit: number | null = null

    const run = () => {
      const forced = options.errors?.[table]
      if (forced) return { data: null, count: null, error: { message: forced } }

      if (op === 'insert') {
        const inserted = (Array.isArray(payload) ? payload : [payload as Row]).map((values) => {
          const row = { id: `${table}-${nextId++}`, ...values }
          tables[table].push(row)
          writes.push({ table, op: 'insert', values })
          return row
        })
        return { data: inserted, count: inserted.length, error: null }
      }

      const matching = tables[table].filter((row) => filters.every((f) => f(row)))

      if (op === 'update') {
        for (const row of matching) Object.assign(row, payload)
        writes.push({
          table,
          op: 'update',
          values: payload as Row,
          matched: matching.map((row) => row.id),
        })
        return { data: matching, count: matching.length, error: null }
      }

      const rows = limit === null ? matching : matching.slice(0, limit)
      return {
        data: countOnly ? null : rows,
        count: wantCount ? matching.length : null,
        error: null,
      }
    }

    const one = (required: boolean) => {
      const result = run()
      if (result.error) return { data: null, error: result.error }
      const row = (result.data ?? [])[0] ?? null
      if (!row && required) return { data: null, error: { message: 'no rows' } }
      return { data: row, error: null }
    }

    const builder = {
      select(_columns?: string, opts?: { count?: string; head?: boolean }) {
        if (opts?.count) wantCount = true
        if (opts?.head) countOnly = true
        return builder
      },
      insert(values: Row | Row[]) {
        op = 'insert'
        payload = values
        return builder
      },
      update(values: Row) {
        op = 'update'
        payload = values
        return builder
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value)
        return builder
      },
      in(column: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column]))
        return builder
      },
      gte(column: string, value: string | number) {
        filters.push((row) => (row[column] as string | number) >= value)
        return builder
      },
      limit(n: number) {
        limit = n
        return builder
      },
      async single() {
        return one(true)
      },
      async maybeSingle() {
        return one(false)
      },
      then<T>(resolve: (value: ReturnType<typeof run>) => T) {
        return Promise.resolve(run()).then(resolve)
      },
    }
    return builder
  }

  return { from, tables, writes, queried }
}
