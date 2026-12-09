import YAML from "yaml"
import { makeFinding, type Finding } from "./finding"
import type { ChangedFile, DbtProjectLayout } from "./diff-filter"
import { codeSpan } from "./format"

/**
 * Data tests that cannot do their job, found from yml alone (any adapter):
 *  - a test that compares a model with itself (`dbt_utils.equality` /
 *    `equal_rowcount` against its own `ref`, or a `relationships` test pointing
 *    at its own column) passes by construction;
 *  - tests added in the PR that inherit `severity: warn` from `dbt_project.yml`
 *    never fail the build, and ones that inherit an `error_if` threshold fail it
 *    only above that threshold;
 *  - a PR that loosens those thresholds in `dbt_project.yml` weakens every test
 *    under that path.
 * Only tests added or changed in the PR are checked. Every name and value from
 * the repository is printed as a code span.
 */

interface TestRef {
  entity: string
  column?: string
  test: string
  args: Record<string, any>
  /** The model's `versions:` (`v` values), when it is versioned. */
  versions?: string[]
}

/** A name or value from the repository as a code span that a backtick, `@`,
 *  `#` or a control character inside cannot break out of. */
const span = (x: unknown) => codeSpan(String(x).replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim())
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Test config keys: they change how a test is run, not which test it is. */
const CONFIG_KEYS = new Set([
  "config",
  "severity",
  "error_if",
  "warn_if",
  "where",
  "limit",
  "store_failures",
  "store_failures_as",
  "fail_calc",
  "enabled",
  "tags",
  "meta",
  "alias",
  "schema",
  "database",
])

const SELF_COMPARE = new Set([
  "equality",
  "equal_rowcount",
  "cardinality_equality",
  "expect_table_row_count_to_equal_other_table",
  "expect_table_aggregation_to_equal_other_table",
])

function parse(text?: string): any {
  if (!text) return undefined
  try {
    return YAML.parse(text)
  } catch {
    return undefined
  }
}

function testsOf(doc: any): TestRef[] {
  const out: TestRef[] = []
  const read = (list: unknown, entity: string, column?: string) => {
    if (!Array.isArray(list)) return
    for (const t of list) {
      if (typeof t === "string") out.push({ entity, column, test: t, args: {}, versions })
      else if (t && typeof t === "object") {
        const [k] = Object.keys(t)
        const args = (t as any)[k]
        if (k) out.push({ entity, column, test: k, args: args && typeof args === "object" ? args : {}, versions })
      }
    }
  }
  let versions: string[] | undefined
  for (const group of ["models", "snapshots", "seeds"]) {
    for (const e of Array.isArray(doc?.[group]) ? doc[group] : []) {
      if (typeof e?.name !== "string") continue
      versions = Array.isArray(e.versions) ? e.versions.map((v: any) => String(v?.v ?? v)) : undefined
      read(e.data_tests ?? e.tests, e.name)
      for (const c of Array.isArray(e.columns) ? e.columns : [])
        if (typeof c?.name === "string") read(c.data_tests ?? c.tests, e.name, c.name)
    }
  }
  return out
}

/** JSON with object keys sorted, so key order in the yml does not matter. */
const stable = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(stable).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`)
          .join(",")}}`
      : JSON.stringify(v)

/** Which test this is: dbt 1.10's `arguments:` read as plain args, and config
 *  (`config:`, `severity`, `where` …) left out, so a migrated, reformatted or
 *  reconfigured test keeps its identity. */
const key = (t: TestRef) => {
  const { arguments: nested, ...rest } = t.args ?? {}
  const args: Record<string, unknown> = { ...(nested && typeof nested === "object" ? nested : {}), ...rest }
  for (const k of CONFIG_KEYS) delete args[k]
  return `${t.entity}|${t.column ?? ""}|${t.test}|${stable(args)}`
}

/** Identity keys of every test a yml declares (empty when it does not parse). */
export function testKeys(text?: string): Set<string> {
  return new Set(testsOf(parse(text)).map(key))
}

const arg = (t: TestRef, name: string) => t.args?.[name] ?? t.args?.arguments?.[name]
const shortName = (test: string) => test.split(".").pop()!.toLowerCase()
const squashed = (v: unknown) => (v === undefined || v === null ? "" : stable(v).replace(/\s+/g, "").toLowerCase())

/** How `v` refers to `entity`: `true` for `ref('entity')`, the pinned version
 *  for `ref('entity', v=2)`, `false` otherwise. */
function refTo(v: unknown, entity: string): boolean | string {
  if (typeof v !== "string") return false
  const name = entity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const m = new RegExp(`ref\\(\\s*['"]${name}['"]\\s*(?:,\\s*(?:v|version)\\s*=\\s*['"]?([\\w.]+)['"]?\\s*)?\\)`).exec(v)
  return m ? (m[1] ?? true) : false
}

/** A reference from a test on `t.entity` back to the same relation: an
 *  unversioned model by plain `ref`; a model with a single version by plain
 *  `ref` or one pinning that version. A model-level test runs once per version,
 *  so with several versions any ref compares different relations. */
function refsSelf(t: TestRef, v: unknown): boolean {
  const ref = refTo(v, t.entity)
  if (!t.versions) return ref === true
  return t.versions.length === 1 && (ref === true || ref === t.versions[0])
}

/** A same-model comparison that filters or groups its two sides differently
 *  (`row_condition` / `compare_row_condition`, `group_by` / `compare_group_by`)
 *  or filters one side with `where` (dbt wraps only `model` in it) does real work. */
function sidesDiffer(t: TestRef): boolean {
  if (squashed(arg(t, "row_condition")) !== squashed(arg(t, "compare_row_condition"))) return true
  if (squashed(arg(t, "group_by")) !== squashed(arg(t, "compare_group_by"))) return true
  return arg(t, "where") !== undefined || t.args?.config?.where !== undefined
}

function finding(file: ChangedFile, model: string | undefined, rule: string, severity: Finding["severity"], title: string, body: string, extra = ""): Finding {
  return makeFinding({
    severity,
    category: "test_coverage",
    title,
    body,
    file: file.path,
    model,
    confidence: "high",
    evidence: { tool: "test-adequacy", result: { rule } },
    ruleKey: `test_coverage:${rule}${extra}`,
  })
}

/**
 * Failing rows an `error_if` condition tolerates: `!= 0` / `> 0` → 0, `> 10` → 10,
 * `>= 10` → 9. Undefined when the condition isn't a simple bound.
 */
function allowedFailures(cond: string | undefined): number | undefined {
  const m = cond ? /^(!=|<>|>=|>)\s*(\d+)$/.exec(cond.trim()) : null
  if (!m) return undefined
  const n = Number(m[2])
  if (m[1] === ">=") return Math.max(0, n - 1)
  if (m[1] === ">") return n
  return n === 0 ? 0 : undefined
}

/** `+severity` / `+error_if` / `+warn_if` (with or without `+`) on one config node. */
function thresholds(node: any): { severity?: string; error_if?: string; warn_if?: string } {
  if (!node || typeof node !== "object") return {}
  const get = (k: string) => (node[`+${k}`] ?? node[k]) as unknown
  const str = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : undefined)
  return { severity: str(get("severity")), error_if: str(get("error_if")), warn_if: str(get("warn_if")) }
}

/**
 * Effective test thresholds for a yml under `segments` (folders below the model
 * path), walking `data_tests:` (or `tests:`) from the top, through the project
 * name, down the folders; deeper levels override. `path` is where the effective
 * value was set. dbt matches a top-level key against package names, so any key
 * other than the project's own name scopes a package and is not walked.
 */
export function inheritedThresholds(projectYml: any, segments: string[]): { severity?: string; error_if?: string; path: string[] } {
  const tree = projectYml?.data_tests ?? projectYml?.tests
  if (!tree || typeof tree !== "object") return { path: [] }
  const name = projectYml?.name
  const chain = typeof name === "string" && name ? [name, ...segments] : []
  const levels: Array<[string[], any]> = [[[], tree]]
  let node = tree
  for (let i = 0; i < chain.length; i++) {
    node = node?.[chain[i]]
    if (!node || typeof node !== "object") break
    levels.push([chain.slice(0, i + 1), node])
  }
  const eff: { severity?: string; error_if?: string } = {}
  let path: string[] = []
  for (const [at, n] of levels) {
    const t = thresholds(n)
    if (t.severity) eff.severity = t.severity
    if (t.error_if) eff.error_if = t.error_if
    if (t.severity || t.error_if) path = at.length ? at : ["(all tests)"]
  }
  return { ...eff, path }
}

/** Folders of a yml below its resource path (e.g. `models/marts/x.yml` → `["marts"]`, `seeds/x.yml` → `[]`). */
function segmentsOf(file: string, layout?: DbtProjectLayout): string[] {
  const root = layout?.root ? layout.root.replace(/\/$/, "") + "/" : ""
  const rel = root && file.startsWith(root) ? file.slice(root.length) : file
  const parts = rel.split("/").slice(0, -1)
  const resourceDirs = layout ? Object.values(layout.dirs).flat() : ["models", "seeds", "snapshots", "tests"]
  return resourceDirs.includes(parts[0]) ? parts.slice(1) : parts
}

export function detectTestAdequacy(input: {
  file: ChangedFile
  oldContent?: string
  newContent?: string
  projectYml?: string
  layout?: DbtProjectLayout
  /** Tests (`testKeys`) in the base versions of every yml in the PR: a test
   *  moved from another file is not new. */
  baseTests?: Set<string>
  /** Lists the file as not fully verified (kind `abstained`). */
  abstain?: (reason: string) => void
}): Finding[] {
  const { file } = input
  if (file.status === "deleted" || input.newContent === undefined) return []
  let newDoc: any
  try {
    newDoc = YAML.parse(input.newContent)
  } catch {
    input.abstain?.("the yml does not parse, so its data tests were not checked")
    return []
  }
  if (!newDoc) return []
  const before = new Set([...testsOf(parse(input.oldContent)).map(key), ...(input.baseTests ?? [])])
  const added = testsOf(newDoc).filter((t) => !before.has(key(t)))
  const out: Finding[] = []

  for (const t of added) {
    const name = shortName(t.test)
    // Different expressions on the same model are a valid invariant (e.g. sum of
    // line items equals the order total); only the same expression is circular.
    const sameExpression =
      name !== "expect_table_aggregation_to_equal_other_table" ||
      String(arg(t, "compare_expression") ?? arg(t, "expression") ?? "").replace(/\s+/g, "").toLowerCase() ===
        String(arg(t, "expression") ?? "").replace(/\s+/g, "").toLowerCase()
    // `cardinality_equality` compares this column with `field` on the other
    // model; against itself it is circular only when the field is the same column.
    const sameField =
      name !== "cardinality_equality" || String(arg(t, "field") ?? "").toLowerCase() === (t.column ?? "").toLowerCase()
    const self =
      (SELF_COMPARE.has(name) &&
        sameExpression &&
        sameField &&
        !sidesDiffer(t) &&
        ["compare_model", "to", "compare_to"].some((a) => refsSelf(t, arg(t, a)))) ||
      (name === "relationships" &&
        refsSelf(t, arg(t, "to")) &&
        // A `where` filters only the child side: a subset of a column is still
        // contained in the whole column.
        String(arg(t, "field") ?? "").toLowerCase() === (t.column ?? "").toLowerCase())
    if (self) {
      // A plain identifier stays bare (the summary drops the `model: ` prefix).
      const plain = IDENT.test(t.entity)
      out.push(
        finding(file, plain ? t.entity : undefined, "test-compares-model-with-itself", "warning",
          `${plain ? t.entity : span(t.entity)}: ${span(t.test)} compares the model with itself`,
          `This test checks ${span(t.entity)}${t.column ? `.${span(t.column)}` : ""} against ${span(`ref('${t.entity}')`)}, so it passes by construction. ` +
            "Point it at the independent source of truth it is meant to reconcile against.", `:${key(t)}`),
      )
    }
  }

  const project = parse(input.projectYml)
  if (added.length && !project)
    input.abstain?.("`dbt_project.yml` could not be read or parsed, so the test thresholds new tests inherit were not checked")
  if (project && added.length) {
    const inherited = inheritedThresholds(project, segmentsOf(file.path, input.layout))
    // dbt resolves `severity` and `error_if` separately: a local `warn_if` or
    // `error_if` still leaves `severity` inherited, and vice versa.
    const local = (t: TestRef, k: "severity" | "error_if") => t.args?.config?.[k] ?? t.args?.[k]
    const inheritingWarn = added.filter((t) => local(t, "severity") === undefined)
    const inheritingThreshold = added.filter(
      (t) => local(t, "error_if") === undefined && String(local(t, "severity") ?? inherited.severity ?? "error").toLowerCase() !== "warn",
    )
    const where = inherited.path.length ? ` (\`data_tests:\` → ${inherited.path.map(span).join(" → ")})` : ""
    if (inheritingWarn.length && inherited.severity === "warn")
      out.push(
        finding(file, undefined, "test-inherits-warn", "suggestion", `${inheritingWarn.length} new test(s) in ${span(file.path)} inherit \`severity: warn\``,
          `They inherit \`severity: warn\` from \`dbt_project.yml\`${where}, so failures are reported but never fail \`dbt build\`. ` +
            "If a test should gate the build, set `config: {severity: error}` on it."),
      )
    else if (inheritingThreshold.length && inherited.error_if && allowedFailures(inherited.error_if) !== 0)
      out.push(
        finding(file, undefined, "test-inherits-threshold", "suggestion", `${inheritingThreshold.length} new test(s) in ${span(file.path)} inherit ${span(`error_if: ${inherited.error_if}`)}`,
          `They fail only when ${span(inherited.error_if)} rows fail, a threshold inherited from \`dbt_project.yml\`${where}. ` +
            "Set `config: {error_if: '!= 0'}` on tests that must catch any bad row."),
      )
  }
  return out
}

/** A `dbt_project.yml` change that loosens test thresholds for a whole path.
 *  A version that cannot be read or parsed is reported through `abstain`. */
export function detectThresholdLoosening(
  file: ChangedFile,
  oldContent?: string,
  newContent?: string,
  abstain?: (reason: string) => void,
): Finding[] {
  const oldDoc = parse(oldContent)
  const newDoc = parse(newContent)
  if (!oldDoc || !newDoc) {
    const side = !oldDoc && !newDoc ? "either version" : !oldDoc ? "the base version" : "the head version"
    abstain?.(`${side} of \`dbt_project.yml\` could not be read or parsed, so loosened test thresholds were not checked`)
    return []
  }
  // Every config path in either version: a deleted override loosens its subtree too.
  const paths = new Map<string, string[]>()
  const visit = (node: any, path: string[]) => {
    if (!node || typeof node !== "object") return
    paths.set(path.join("\u0000"), path)
    for (const [k, v] of Object.entries(node)) if (!k.startsWith("+") && v && typeof v === "object") visit(v, [...path, k])
  }
  visit(oldDoc?.data_tests ?? oldDoc?.tests, [])
  visit(newDoc?.data_tests ?? newDoc?.tests, [])
  // Effective values at a path, walking the tree from the top (no project-name prepend:
  // the path already names it when the config does).
  const effective = (doc: any, path: string[]) => {
    const eff: { severity: string; error_if?: string } = { severity: "error" }
    let node = doc?.data_tests ?? doc?.tests
    for (let i = 0; i <= path.length && node && typeof node === "object"; i++) {
      const t = thresholds(node)
      if (t.severity) eff.severity = t.severity
      if (t.error_if) eff.error_if = t.error_if
      node = node[path[i]]
    }
    return eff
  }
  const loosened = (path: string[]) => {
    const prev = effective(oldDoc, path)
    const next = effective(newDoc, path)
    const toWarn = next.severity === "warn" && prev.severity !== "warn"
    // Only a bound that tolerates more failing rows loosens; a changed condition
    // that isn't a simple bound is still reported.
    const allowed = allowedFailures(next.error_if)
    const looserThreshold =
      next.severity !== "warn" &&
      prev.severity !== "warn" &&
      next.error_if !== prev.error_if &&
      !!next.error_if &&
      (allowed === undefined || allowed > (allowedFailures(prev.error_if) ?? 0))
    return toWarn ? { why: "`severity: warn` now applies" } : looserThreshold ? { why: `${span(`error_if: ${next.error_if}`)} now applies` } : undefined
  }
  const out: Finding[] = []
  for (const path of paths.values()) {
    const hit = loosened(path)
    // Report only the topmost loosened path, not each folder below it.
    if (!hit || (path.length && loosened(path.slice(0, -1)))) continue
    const label = path.join(" → ") || "(all tests)"
    out.push(
      finding(file, undefined, "test-thresholds-loosened", "warning", `test thresholds loosened for ${span(label)}`,
        `${hit.why} to every data test under ${span(label)} in \`dbt_project.yml\`, so those tests stop failing the build. ` +
          "Prefer setting it on the specific tests that need it.", `:${label}`),
    )
  }
  return out
}
