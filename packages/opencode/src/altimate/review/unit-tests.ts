import YAML from "yaml"
import { makeFinding, type Finding } from "./finding"
import type { ChangedFile } from "./diff-filter"
import { codeSpan } from "./format"

const inlineCode = (x: string) => codeSpan(x.replace(/\s+/g, " "))

/**
 * dbt unit tests whose fixtures cannot exercise the model. When every `given`
 * input has `rows: []`:
 *  - `expect` with no rows: the model's logic over its inputs is never tested;
 *  - `expect` with rows: the model has nothing to transform, so the test can
 *    only pass if the model emits constant rows.
 * One empty input is normal (an empty `this` for an `is_incremental` test), so
 * the rule needs all of them empty. Only unit tests added or changed in this
 * PR are checked; `format: csv`/`sql` fixtures are skipped.
 */

interface UnitTest {
  name?: string
  /** Any YAML value: read as text. */
  model?: unknown
  given?: Array<{ input?: string; rows?: unknown; format?: string }>
  expect?: { rows?: unknown; format?: string }
}

function unitTestsOf(doc: unknown): Map<string, UnitTest> {
  const out = new Map<string, UnitTest>()
  const list = (doc as { unit_tests?: unknown })?.unit_tests
  if (!Array.isArray(list)) return out
  for (const t of list) {
    // dbt identifies a unit test by its model and its name.
    if (t && typeof t === "object" && typeof (t as UnitTest).name === "string")
      out.set(`${String((t as UnitTest).model ?? "")}\u0000${(t as UnitTest).name}`, t as UnitTest)
  }
  return out
}

const isDict = (f?: string) => f === undefined || f === "dict"

export function detectUnitTestFixtures(file: ChangedFile, oldContent?: string, newContent?: string): Finding[] {
  if (file.status === "deleted" || !newContent) return []
  let newDoc: unknown
  let oldDoc: unknown
  try {
    newDoc = YAML.parse(newContent)
    oldDoc = oldContent ? YAML.parse(oldContent) : undefined
  } catch {
    return []
  }
  const before = unitTestsOf(oldDoc)
  const out: Finding[] = []
  for (const [key, test] of unitTestsOf(newDoc)) {
    const name = test.name!
    const prev = before.get(key)
    if (prev && JSON.stringify(prev) === JSON.stringify(test)) continue
    const given = Array.isArray(test.given) ? test.given : []
    const allInputsEmpty = given.length > 0 && given.every((g) => isDict(g?.format) && Array.isArray(g?.rows) && g.rows.length === 0)
    const expectRows = test.expect?.rows
    if (!allInputsEmpty || !isDict(test.expect?.format) || !Array.isArray(expectRows)) continue
    // YAML may give a number or a boolean: names are text.
    const model = test.model == null ? "" : String(test.model)
    const passesAnyway = expectRows.length === 0
    out.push(
      makeFinding({
        severity: passesAnyway ? "suggestion" : "warning",
        category: "test_coverage",
        // Names come from the PR's yml: code spans on one line, so a backtick,
        // a line break or `@` in them can neither break the comment nor ping.
        title: passesAnyway
          ? `${inlineCode(model || name)}: unit test ${inlineCode(name)} doesn't exercise the model`
          : `${inlineCode(model || name)}: unit test ${inlineCode(name)} expects rows from empty inputs`,
        body: passesAnyway
          ? "Every `given` input has `rows: []` and `expect` has no rows, so the model's logic over its inputs is never tested. " +
            "Add input rows that exercise the logic under test."
          : `Every \`given\` input has \`rows: []\` but \`expect\` has ${expectRows.length} row(s): the model has nothing to transform. ` +
            "Add input rows that exercise the changed logic.",
        file: file.path,
        model: model || undefined,
        confidence: "high",
        evidence: { tool: "unit-test-fixtures", result: { rule: passesAnyway ? "unit_test_no_input_rows" : "unit_test_empty_inputs", test: name } },
        ruleKey: `test_coverage:unit-test-empty-inputs:${model}:${name}`,
      }),
    )
  }
  return out
}
