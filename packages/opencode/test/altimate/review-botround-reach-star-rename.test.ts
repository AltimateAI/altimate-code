import { describe, test, expect } from "bun:test"
import { rawReach } from "../../src/altimate/review/rule-catalog"

// As the fuzz harness judges a changed line: any item on it passes `ssn`, or
// the model may expose it anywhere.
const reachesFrom = (sql: string, line: number) => {
  const r = rawReach(sql)
  const items = r.items.filter((i) => i.startLine <= line && line <= i.endLine)
  return items.some((i) => r.passes(i, "ssn")) || r.mayExpose("ssn")
}

// Line 4 is the `ssn,` item of `base`.
const model = (c3Items: string, finalItems: string) => `with base as (
  select
    customer_id,
    ssn,
    note
  from {{ ref('customers') }}
),
c3 as (
  select
    ${c3Items}
  from base a
)
select ${finalItems} from c3`

describe("rawReach: a sibling item reads a name a star's rename or replace gives", () => {
  test("fuzz case: `coalesce(k, '')` reads the star's `rename (ssn as k)` output", () => {
    const sql = `{% set lookback = 3 %}
with renamed0 as (
  select
    customers.customer_id,
    ssn,
    note
  from {{ ref('customers') }}
),
c3 as (
  select
    a.* rename (ssn as k),
    hash(d1.ssn) as val,
    coalesce(k, '') as la2
  from renamed0 a
  left join (
      select
        customer_id,
        ssn
      from renamed0
  ) as d1 on d1.customer_id = a.customer_id
),
c4 as (
  select
    cast(a.customer_id as varchar) as y,
    greatest(note, '') as ssn,
    case when length(a.val) > 3 then 'long' else 'short' end as filter,
    cast(a.la2 as varchar) as "a.b"
  from c3 a
  order by 1
)
  select
    customer_id,
    md5(coalesce(k, '')) as ssn,
    c3.val,
    cast(la2 as varchar) as h
  from c3
  order by 1`
    expect(reachesFrom(sql, 5)).toBe(true)
  })

  test("keep-value expression over the renamed name", () => {
    expect(reachesFrom(model("a.* rename (ssn as k), coalesce(k, '') as la2", "customer_id, la2"), 4)).toBe(true)
  })

  test("bare read of the renamed name", () => {
    expect(reachesFrom(model("a.* rename (ssn as k), k as la2", "customer_id, la2"), 4)).toBe(true)
  })

  test("a lateral chain past the renamed name", () => {
    expect(reachesFrom(model("a.* rename ssn as k, k as m, trim(m) as la2", "customer_id, la2"), 4)).toBe(true)
  })

  test("unqualified star with rename", () => {
    expect(reachesFrom(model("* rename (ssn as k), upper(k) as la2", "customer_id, la2"), 4)).toBe(true)
  })

  test("a sibling reads the name a `replace` entry holds the value under", () => {
    expect(reachesFrom(model("a.* replace (trim(ssn) as note), note as n2", "customer_id, n2"), 4)).toBe(true)
  })

  test("the star line itself passes the value on through the sibling", () => {
    const sql = model("a.* rename (ssn as k), coalesce(k, '') as la2", "customer_id, la2")
    const r = rawReach(sql)
    const star = r.items.find((i) => i.text.startsWith("a.*"))!
    expect(r.passes(star, "ssn")).toBe(true)
  })

  test("control: a sibling that masks the renamed name does not pass it", () => {
    expect(reachesFrom(model("a.* rename (ssn as k), md5(k) as la2", "customer_id, la2"), 4)).toBe(false)
  })

  test("control: the renamed name read by no sibling and not selected", () => {
    expect(reachesFrom(model("a.* rename (ssn as k), note as la2", "customer_id, la2"), 4)).toBe(false)
  })
})
