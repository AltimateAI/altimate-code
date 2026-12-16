/** Core's own SQL parser errors (altimate-core 0.9): `sql parser error: Expected: …`,
 *  `Parse error at line 1, column 11: …`, `Syntax error: …` / `Syntax error at line …`,
 *  `Failed to parse query …` / `Failed to parse MERGE statement`, `Unsupported statement …`,
 *  `Tokenization error at line …` (an unterminated string or escape the dialect lacks).
 *  Generic phrases (`expected 2 arguments, got 1`, `JSON Parse error: Unexpected token`)
 *  are engine faults, not abstentions. */
const PARSE_FAILURE_RE =
  /\bsql parser error\b|\b(parse|syntax) error at line \d|\bsyntax error:|\bparser error:|\bfailed to parse (query\b|ddl\b|template sql\b|[a-z][a-z _/]* statement\b)|\bunsupported statement\b|\btokenization error\b/i

export function isParseFailure(message: string): boolean {
  return PARSE_FAILURE_RE.test(message)
}
