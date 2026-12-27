/**
 * Type definitions for all dispatcher method contracts.
 * Originally from bridge/protocol.ts — now the canonical location for all method types.
 */

// --- SQL ---

export interface SqlExecuteParams {
  sql: string
  warehouse?: string
  limit?: number
  /** Execution deadline in ms; `0` uses the default. Omitted: the connection's
   *  `query_timeout_ms`, then `ALTIMATE_SQL_QUERY_TIMEOUT_MS`, then 120 s. */
  query_timeout_ms?: number
  /** Run PostgreSQL read probes in a read-only transaction. */
  read_only?: boolean
}

export interface SqlExecuteResult {
  columns: string[]
  rows: any[][]
  row_count: number
  truncated: boolean
  error?: string
  /** How the statement that ran differs from the one submitted. */
  sql_note?: string
}

// --- SQL Analyze ---

export interface SqlAnalyzeParams {
  sql: string
  dialect?: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface SqlAnalyzeIssue {
  type: string
  rule?: string
  severity: string
  message: string
  recommendation: string
  location?: string
  confidence: string
}

export interface SqlAnalyzeResult {
  success: boolean
  issues: SqlAnalyzeIssue[]
  issue_count: number
  confidence: string
  confidence_factors: string[]
  error?: string
}

// --- SQL Translate ---

export interface SqlTranslateParams {
  sql: string
  source_dialect: string
  target_dialect: string
}

export interface SqlTranslateResult {
  success: boolean
  translated_sql?: string
  source_dialect: string
  target_dialect: string
  warnings: string[]
  error?: string
}

// --- SQL Optimize ---

export interface SqlOptimizeSuggestion {
  type: string // REWRITE, INDEX_HINT, STRUCTURE, PERFORMANCE
  description: string
  before?: string
  after?: string
  impact: string // high, medium, low
}

export interface SqlOptimizeParams {
  sql: string
  dialect?: string
  schema_context?: Record<string, any>
}

export interface SqlAntiPattern {
  type: string
  severity: string
  message: string
  recommendation: string
  location?: string
  confidence: string
}

export interface SqlOptimizeResult {
  success: boolean
  original_sql: string
  optimized_sql?: string
  suggestions: SqlOptimizeSuggestion[]
  anti_patterns: SqlAntiPattern[]
  confidence: string
  error?: string
}

// --- Schema ---

export interface SchemaListParams {
  schema_name?: string
  warehouse?: string
}

export interface SchemaListResult {
  warehouse: string
  tables: Array<{
    schema: string
    name: string
    type: string
    row_count?: number
    row_count_estimated?: boolean
  }>
  schemas?: Array<{ name: string; table_count?: number }>
  fallback?: boolean
  truncated: boolean
}

export interface SchemaInspectParams {
  table: string
  schema_name?: string
  /** Database/catalog name — needed for cross-database queries (Snowflake, BigQuery) */
  database?: string
  warehouse?: string
}

export interface SchemaColumn {
  name: string
  data_type: string
  nullable: boolean
  primary_key: boolean
  description?: string
}

export interface SchemaInspectResult {
  table: string
  schema_name?: string
  warehouse?: string
  resolution?: string
  addressing_hint?: string
  columns: SchemaColumn[]
  row_count?: number
}

// --- Lineage ---

export interface LineageCheckParams {
  sql: string
  dialect?: string
  schema_context?: Record<string, { name: string; data_type: string }[]>
}

export interface LineageEdge {
  source_table: string
  source_column: string
  target_table: string
  target_column: string
  transform?: string
}

export interface LineageCheckResult {
  success: boolean
  data: Record<string, unknown>
  error?: string
}

// --- dbt ---

export interface DbtRunParams {
  command?: string
  select?: string
  args?: string[]
  project_dir?: string
}

export interface DbtRunResult {
  stdout: string
  stderr: string
  exit_code: number
}

export interface DbtManifestParams {
  path: string
}

export interface ModelColumn {
  name: string
  data_type: string
  description?: string
}

export interface DbtModelInfo {
  unique_id: string
  name: string
  description?: string
  schema_name?: string
  database?: string
  materialized?: string
  depends_on: string[]
  columns: ModelColumn[]
  /** Source-relative file path (for resolving compiled SQL of downstream models). */
  path?: string
  /**
   * Primary/unique key columns, resolved from contract constraints or — when no
   * contract exists — an unambiguous `unique` / `unique_combination_of_columns`
   * test. Powers fan-out detection (lint L037).
   */
  primary_key?: string[]
}

export interface DbtSourceInfo {
  unique_id: string
  name: string
  description?: string
  source_name: string
  schema_name?: string
  database?: string
  columns: ModelColumn[]
}

export interface DbtTestInfo {
  unique_id: string
  name: string
  depends_on: string[]
}

export interface DbtManifestResult {
  models: DbtModelInfo[]
  sources: DbtSourceInfo[]
  tests: DbtTestInfo[]
  /** Seeds parsed from the manifest (extracted like models for ref() resolution) */
  seeds: DbtModelInfo[]
  /** Snapshots parsed from the manifest (extracted like models for ref() resolution) */
  snapshots: DbtModelInfo[]
  source_count: number
  model_count: number
  test_count: number
  snapshot_count: number
  seed_count: number
  /** Adapter type from manifest metadata (e.g. "snowflake", "bigquery") */
  adapter_type?: string
}

// --- dbt Unit Test Generation ---

export interface DbtUnitTestGenParams {
  /** Path to dbt manifest.json (must be compiled first) */
  manifest_path: string
  /** Model name or unique_id to generate tests for */
  model: string
  /** SQL dialect override (auto-detected from manifest if omitted) */
  dialect?: string
  /** Number of test scenarios to generate (default: 3) */
  max_scenarios?: number
}

/** A single mock input for a ref() or source() dependency */
export interface UnitTestMockInput {
  /** e.g. ref('stg_orders') or source('raw', 'orders') */
  input: string
  /** Mock rows in dict format */
  rows: Record<string, unknown>[]
  /** Use sql format instead of dict (required for ephemeral models) */
  format?: "dict" | "sql"
  /** Raw SQL when format is "sql" */
  sql?: string
}

/** A single generated unit test case */
export interface UnitTestCase {
  /** Test name (snake_case, descriptive) */
  name: string
  /** Human-readable description of what this test verifies */
  description: string
  /** Category: happy_path, null_handling, edge_case, boundary, incremental */
  category: string
  /** Which logic branch or SQL construct this test targets */
  target_logic: string
  /** Mock inputs for upstream dependencies */
  given: UnitTestMockInput[]
  /** Expected output rows */
  expect_rows: Record<string, unknown>[]
  /** Macro overrides (e.g., is_incremental) */
  overrides?: {
    macros?: Record<string, unknown>
    vars?: Record<string, unknown>
  }
}

/** Semantic context about the model and its lineage for LLM-assisted refinement */
export interface UnitTestContext {
  /** Model-level description from schema.yml */
  model_description?: string
  /** Compiled SQL of the model under test */
  compiled_sql: string
  /** Column lineage: output_col → ["input_table.input_col", ...] */
  column_lineage: Record<string, string[]>
  /** Upstream dependency context: name, description, columns with descriptions */
  upstream: Array<{
    name: string
    ref: string // e.g. "ref('stg_orders')" or "source('raw', 'orders')"
    description?: string
    columns: Array<{ name: string; data_type: string; description?: string }>
  }>
  /** Output column descriptions */
  output_columns: Array<{ name: string; data_type: string; description?: string }>
}

export interface DbtUnitTestGenResult {
  success: boolean
  model_name: string
  model_unique_id?: string
  materialized?: string
  /** Number of upstream dependencies */
  dependency_count: number
  /** Generated test cases */
  tests: UnitTestCase[]
  /** Complete YAML output ready to paste into schema.yml */
  yaml: string
  /** Semantic context for LLM-assisted test refinement */
  context?: UnitTestContext
  /** SQL anti-patterns that informed edge case generation */
  anti_patterns: string[]
  /** Warnings (e.g., missing compiled SQL, ephemeral deps) */
  warnings: string[]
  error?: string
}

// --- Warehouse ---

export interface WarehouseListParams {}

export interface WarehouseInfo {
  name: string
  type: string
  database?: string
}

export interface WarehouseListResult {
  warehouses: WarehouseInfo[]
}

export interface WarehouseTestParams {
  name: string
}

export interface WarehouseTestResult {
  connected: boolean
  error?: string
  // altimate_change start — distinguish infrastructure faults from config faults
  /** Coarse cause, from `categorizeConnectionError` (e.g. `driver_missing`, `auth_failed`). */
  error_category?: string
  /**
   * True when the failure is in the local client — a driver that will not load,
   * an open that never completed — rather than in the connection's
   * configuration or the remote warehouse. These are not the caller's fault and
   * are not fixable by editing the connection.
   */
  infrastructure?: boolean
  /**
   * True when the failure clears on its own once another process lets go — a
   * store locked by another writer. Still `infrastructure`, but the response is
   * to close the conflicting connection and retry, not to stop and report.
   */
  recoverable?: boolean
  // altimate_change end
}

// --- Warehouse Management ---

export interface WarehouseAddParams {
  name: string
  config: Record<string, unknown>
}

export interface WarehouseAddResult {
  success: boolean
  name: string
  type: string
  error?: string
  /** Credentials that could not be stored securely, and so were not saved. */
  warnings?: string[]
}

export interface WarehouseRemoveParams {
  name: string
}

export interface WarehouseRemoveResult {
  success: boolean
  error?: string
  /** Set when the connection was removed but some of its stored credentials could not be deleted. */
  warnings?: string[]
}

// --- Docker Discovery ---

export interface DockerContainer {
  container_id: string
  name: string
  image: string
  db_type: string
  host: string
  port: number
  user?: string
  password?: string
  database?: string
  status: string
}

export interface WarehouseDiscoverResult {
  containers: DockerContainer[]
  container_count: number
  error?: string
}

// --- Schema Cache (Indexing & Search) ---

export interface SchemaIndexParams {
  warehouse: string
  signal?: AbortSignal
  timeout_ms?: number
}

export interface SchemaIndexResult {
  warehouse: string
  type: string
  schemas_indexed: number
  tables_indexed: number
  columns_indexed: number
  timestamp: string
  partial?: boolean
  note?: string
}

export interface SchemaSearchParams {
  query: string
  warehouse?: string
  limit?: number
}

export interface SchemaSearchTableResult {
  warehouse: string
  database?: string
  schema_name: string
  name: string
  type: string
  row_count?: number
  fqn: string
}

export interface SchemaSearchColumnResult {
  warehouse: string
  database?: string
  schema_name: string
  table: string
  name: string
  data_type?: string
  nullable: boolean
  fqn: string
}

export interface SchemaSearchResult {
  tables: SchemaSearchTableResult[]
  columns: SchemaSearchColumnResult[]
  query: string
  match_count: number
}

export interface SchemaCacheStatusParams {}

export interface SchemaCacheWarehouseStatus {
  name: string
  type: string
  last_indexed?: string
  databases_count: number
  schemas_count: number
  tables_count: number
  columns_count: number
}

export interface SchemaCacheStatusResult {
  warehouses: SchemaCacheWarehouseStatus[]
  total_tables: number
  total_columns: number
  cache_path: string
}

// --- SQL Explain ---

export interface SqlExplainParams {
  sql: string
  warehouse?: string
  analyze?: boolean
}

export interface SqlExplainResult {
  success: boolean
  plan_text?: string
  plan_rows: Record<string, unknown>[]
  error?: string
  warehouse_type?: string
  analyzed: boolean
}

// --- SQL Format ---

export interface SqlFormatParams {
  sql: string
  dialect?: string
  indent?: number
}

export interface SqlFormatResult {
  success: boolean
  formatted_sql?: string
  statement_count: number
  error?: string
}

// --- SQL Fix ---

export interface SqlFixParams {
  sql: string
  error_message: string
  dialect?: string
}

export interface SqlFixSuggestion {
  type: string
  message: string
  confidence: string
  fixed_sql?: string
}

export interface SqlFixResult {
  success: boolean
  original_sql: string
  fixed_sql?: string
  error_message: string
  suggestions: SqlFixSuggestion[]
  suggestion_count: number
  error?: string
}

// --- SQL Autocomplete ---

export interface SqlAutocompleteParams {
  prefix: string
  position?: string
  warehouse?: string
  table_context?: string[]
  limit?: number
}

export interface SqlAutocompleteSuggestion {
  name: string
  type: string
  detail?: string
  fqn?: string
  table?: string
  warehouse?: string
  in_context: boolean
}

export interface SqlAutocompleteResult {
  suggestions: SqlAutocompleteSuggestion[]
  prefix: string
  position: string
  suggestion_count: number
}

// --- FinOps: Query History ---

export interface QueryHistoryParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  days?: number
  limit?: number
  user?: string
  warehouse_filter?: string
}

export interface QueryHistoryResult {
  success: boolean
  queries: Record<string, unknown>[]
  summary: Record<string, unknown>
  warehouse_type?: string
  error?: string
}

// --- FinOps: Credit Analysis ---

export interface CreditAnalysisParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  days?: number
  limit?: number
  warehouse_filter?: string
}

export interface CreditAnalysisResult {
  success: boolean
  daily_usage: Record<string, unknown>[]
  warehouse_summary: Record<string, unknown>[]
  total_credits: number
  days_analyzed: number
  recommendations: Record<string, unknown>[]
  error?: string
}

// --- FinOps: Expensive Queries ---

export interface ExpensiveQueriesParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  days?: number
  limit?: number
}

export interface ExpensiveQueriesResult {
  success: boolean
  queries: Record<string, unknown>[]
  query_count: number
  days_analyzed: number
  error?: string
}

// --- FinOps: Databricks SQL warehouse savings ---

export interface DatabricksSavingsParams {
  /** Databricks connection name. If omitted, the first Databricks connection is used. */
  warehouse?: string
  /** Clock override for tests; the window ends at 00:00 UTC on the latest date at least a day before this instant. */
  now_ms?: number
}

/** One saving on one resource, as altimate-core reports it. */
export interface DatabricksSavingsFinding {
  check_id:
    | "wh_classic_pro_to_serverless"
    | "wh_oversized"
    | "ap_idle_cluster"
    | "jobs_on_all_purpose_compute"
    | "submit_run_on_all_purpose_compute"
  title: string
  /** `workload`: a submitted workload, its id the orchestrator and run name joined by `:`. */
  resource_type: "sql_warehouse" | "cluster" | "job" | "workload"
  resource_id: string
  resource_name: string
  /** The workspace the resource is in. */
  workspace_id?: string | null
  severity: "critical" | "high" | "medium" | "low"
  daily_min: number
  daily_max: number
  monthly_min: number
  monthly_max: number
  evidence: DatabricksSavingsEvidence
}

/** What a Databricks finding rests on, field for field as altimate-core's `Evidence` serializes it. */
export type DatabricksSavingsEvidence =
  | {
      kind: "serverless"
      warehouse_type: string
      warehouse_size: string | null
      idle_ratio: number
      wall_clock_uptime_hours: number
      total_query_count: number
      total_dbu_consumed: number
      price_per_dbu: number
      serverless_price_per_dbu: number
      current_dbu_cost: number
      projected_serverless_dbu_cost: number
      wasted_cost: number
    }
  | {
      kind: "over_sized"
      current_size: string
      recommended_size: string
      available_cores: number
      p99_utilization: number
      parallelism_query_count: number
      no_spill_query_pct: number
      no_queue_query_pct: number
      current_dbu_per_hour: number
      recommended_dbu_per_hour: number
      total_cost: number
      wasted_cost: number
    }
  | {
      kind: "idle_cluster"
      idle_pattern: string
      idle_ratio: number
      auto_termination_minutes: number | null
      active_days: number
      avg_cpu_active_pct: number
      peak_cpu_active_pct: number
      total_cost: number
      wasted_cost: number
    }
  | {
      kind: "job_on_all_purpose"
      host_cluster_id: string
      host_cluster_name: string
      trigger_type: string
      task_runs: number
      task_hours: number
      estimated_dbus: number
      all_purpose_rate_per_dbu: number
      jobs_rate_per_dbu: number
      jobs_rate_estimated: boolean
      wasted_cost: number
    }
  | {
      kind: "submit_run_on_all_purpose"
      orchestrator: string
      host_cluster_id: string
      host_cluster_name: string
      submit_runs: number
      run_hours: number
      estimated_dbus: number
      all_purpose_rate_per_dbu: number
      jobs_rate_per_dbu: number
      jobs_rate_estimated: boolean
      wasted_cost: number
    }

/** A flagged SQL warehouse's cost at each alternative, as altimate-core computes it. */
export interface DatabricksWhatIf {
  resource_id: string
  resource_name: string
  workspace_id: string | null
  current_label: string
  current_monthly_cost: number
  choices: { label: string; monthly_cost: number; monthly_saving: number; fits: boolean; cores: number; cores_needed: number }[]
}

export interface DatabricksSavingsReport {
  lookback_days: number
  /** Largest monthly saving first. */
  findings: DatabricksSavingsFinding[]
  /** Each resource counted once, at its largest low end and largest high end. */
  total: { monthly_min: number; monthly_max: number; resources: number }
  what_if: DatabricksWhatIf[]
}

export interface DatabricksSavingsResult {
  success: boolean
  /** The days the facts cover: `start` inclusive, `end` exclusive, at 00:00 UTC (YYYY-MM-DD). */
  window: { start: string; end: string }
  /** The connection that ran the check, and the SQL warehouse it runs on. */
  warehouse?: string
  ran_on?: string
  /** Distinct workspaces across every warehouse, cluster and job row checked, with or without a finding. */
  workspaces_checked?: number
  warehouses_checked?: number
  clusters_checked?: number
  jobs_checked?: number
  /** Distinct workloads of one-time submissions (orchestrator and run name) checked. */
  submitted_workloads_checked?: number
  /** Checks whose system tables the connection could not read. */
  skipped?: { check: string; reason: string }[]
  /** What a query read only the first 10,000 of, e.g. `job task rows`. */
  limited?: string[]
  /** Each SQL warehouse as it is now, and its cost over the window. */
  warehouses?: { id: string; workspace_id?: string | null; name: string; type: string; size: string | null; window_cost: number }[]
  report?: DatabricksSavingsReport
  error?: string
}

// --- FinOps: Snowflake warehouse savings ---

export interface SnowflakeSavingsParams {
  /** Snowflake connection name. If omitted, the first Snowflake connection is used. */
  warehouse?: string
  /** Clock override for tests; the window ends on the UTC date six hours before this instant. */
  now_ms?: number
}

/** One saving on one warehouse, as altimate-core reports it. Monthly figures are 0 when it has no dollar estimate. */
export interface SnowflakeSavingsFinding {
  check_id: "high_idle_time" | "downsize_warehouse" | "underutilized_cluster" | "frequent_restart_overcharge"
  title: string
  resource_type: "sql_warehouse"
  resource_id: string
  resource_name: string
  workspace_id?: null
  severity: "critical" | "high" | "medium" | "low"
  daily_min: number
  daily_max: number
  monthly_min: number
  monthly_max: number
  evidence: SnowflakeSavingsEvidence
}

/** What a Snowflake finding rests on, field for field as altimate-core's `Evidence` serializes it. */
export type SnowflakeSavingsEvidence =
  | {
      kind: "high_idle_time"
      idle_ratio: number
      idle_seconds: number
      active_seconds: number
      flagged_days: string[]
      credits_used: number
      price_per_credit: number
      wasted_cost: number
    }
  | {
      kind: "downsize_warehouse"
      current_size: string
      recommended_size: string
      /** Each signal is present only when it qualified the warehouse; at least one of the two is. */
      short_period_percent: number | null
      sub_five_second_percent: number | null
      query_count: number
      cost_basis: number
      price_per_credit: number
    }
  | {
      /** The top cluster is always cluster `max_cluster_count`: core reports no cluster number. */
      kind: "underutilized_cluster"
      max_cluster_count: number
      recommended_max_cluster_count: number
      /** The top cluster's highest idle %, on days that qualified on it; null when none did. */
      highest_idle_percent: number | null
      /** On days the top cluster qualified by barely running: its runtime as a % of the cluster below's (highest). */
      dwarfed_runtime_percent: number | null
      /** On those days, the idle % of the cluster below (lowest); null when no day qualified that way. */
      below_idle_percent: number | null
      flagged_days: string[]
    }
  | {
      kind: "frequent_restart"
      bounces: number
      double_billed_seconds: number
      credits_per_hour: number
      flagged_days: string[]
      price_per_credit: number
    }

export interface SnowflakeSavingsReport {
  lookback_days: number
  price_per_credit: number
  /** Largest monthly saving first; findings with no dollar estimate last. */
  findings: SnowflakeSavingsFinding[]
  /** Warehouses with a dollar saving, each counted once at its largest low and high end. */
  total: { monthly_min: number; monthly_max: number; resources: number }
  /** Always empty: no Snowflake rule prices alternatives. */
  what_if: DatabricksWhatIf[]
}

export interface SnowflakeSavingsResult {
  success: boolean
  /** The days the facts cover: `start` inclusive, `end` exclusive (YYYY-MM-DD, UTC). */
  window: { start: string; end: string }
  /** The connection that ran the check, and the warehouse its configuration names. */
  warehouse?: string
  ran_on?: string
  warehouses_checked?: number
  /** The dollars one credit is priced at, and where that came from. */
  price?: { per_credit: number; source: "rate_sheet" | "list_price"; as_of?: string }
  /** Checks whose views the connection could not read, and billed warehouses it could not list. */
  skipped?: { check: string; reason: string }[]
  /** What a query read only the first rows of, e.g. `active periods`. */
  limited?: string[]
  /** Each warehouse as it is now, and its cost over the window. */
  warehouses?: { id: string; workspace_id?: string | null; name: string; type: string; size: string | null; window_cost: number }[]
  report?: SnowflakeSavingsReport
  error?: string
}

// --- FinOps: Warehouse Advisor ---

export interface WarehouseAdvisorParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  days?: number
}

export interface WarehouseAdvisorResult {
  success: boolean
  warehouse_load: Record<string, unknown>[]
  warehouse_performance: Record<string, unknown>[]
  recommendations: Record<string, unknown>[]
  days_analyzed: number
  error?: string
}

// --- FinOps: Unused Resources ---

export interface UnusedResourcesParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  days?: number
  limit?: number
}

export interface UnusedResourcesResult {
  success: boolean
  unused_tables: Record<string, unknown>[]
  idle_warehouses: Record<string, unknown>[]
  summary: Record<string, unknown>
  days_analyzed: number
  error?: string
}

// --- FinOps: Role & Access ---

export interface RoleGrantsParams {
  /** Warehouse connection name. If omitted, the first compatible warehouse is auto-picked. */
  warehouse?: string
  role?: string
  object_name?: string
  limit?: number
}

export interface RoleGrantsResult {
  success: boolean
  grants: Record<string, unknown>[]
  grant_count: number
  privilege_summary: Record<string, number>
  error?: string
}

export interface RoleHierarchyParams {
  /** Warehouse connection name. If omitted, the first compatible (Snowflake) warehouse is auto-picked. */
  warehouse?: string
}

export interface RoleHierarchyResult {
  success: boolean
  hierarchy: Record<string, unknown>[]
  role_count: number
  error?: string
}

export interface UserRolesParams {
  /** Warehouse connection name. If omitted, the first compatible (Snowflake) warehouse is auto-picked. */
  warehouse?: string
  user?: string
  limit?: number
}

export interface UserRolesResult {
  success: boolean
  assignments: Record<string, unknown>[]
  assignment_count: number
  error?: string
}

// --- Schema: PII Detection ---

export interface PiiDetectParams {
  warehouse?: string
  schema_name?: string
  table?: string
}

export interface PiiFinding {
  warehouse: string
  schema: string
  table: string
  column: string
  data_type?: string
  pii_category: string
  confidence: string
}

export interface PiiDetectResult {
  success: boolean
  findings: PiiFinding[]
  finding_count: number
  columns_scanned: number
  by_category: Record<string, number>
  tables_with_pii: number
}

// --- Schema: Metadata Tags ---

export interface TagsGetParams {
  warehouse: string
  object_name?: string
  tag_name?: string
  limit?: number
}

export interface TagsGetResult {
  success: boolean
  tags: Record<string, unknown>[]
  tag_count: number
  tag_summary: Record<string, number>
  error?: string
}

export interface TagsListParams {
  warehouse: string
  limit?: number
}

export interface TagsListResult {
  success: boolean
  tags: Record<string, unknown>[]
  tag_count: number
  error?: string
}

// --- SQL Diff ---

export interface SqlDiffParams {
  original: string
  modified: string
  context_lines?: number
  /** Optional parsing-dialect hint forwarded to the equivalence engine. */
  dialect?: string
}

export interface SqlDiffResult {
  has_changes: boolean
  unified_diff: string
  additions: number
  deletions: number
  change_count: number
  similarity: number
  changes: Record<string, unknown>[]
}

// --- SQL Rewrite ---

export interface SqlRewriteRule {
  rule: string // "SELECT_STAR", "NON_SARGABLE", "LARGE_IN_LIST"
  original_fragment: string
  rewritten_fragment: string
  explanation: string
  can_auto_apply: boolean
}

export interface SqlRewriteParams {
  sql: string
  dialect?: string
  schema_context?: Record<string, any>
}

export interface SqlRewriteResult {
  success: boolean
  original_sql: string
  rewritten_sql?: string
  rewrites_applied: SqlRewriteRule[]
  error?: string
}

// --- Schema Change Detection ---

export interface ColumnChange {
  column: string
  change_type: string // "DROPPED", "ADDED", "TYPE_CHANGED", "RENAMED"
  severity: string // "breaking", "warning", "info"
  message: string
  old_type?: string
  new_type?: string
  new_name?: string
}

export interface SchemaDiffParams {
  old_sql: string
  new_sql: string
  dialect?: string
  schema_context?: Record<string, any>
}

export interface SchemaDiffResult {
  success: boolean
  changes: ColumnChange[]
  has_breaking_changes: boolean
  summary: Record<string, number>
  error?: string
}

// --- altimate-core ---

export interface AltimateCoreValidateParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreLintParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreSafetyParams {
  sql: string
}

export interface AltimateCoreTranspileParams {
  sql: string
  from_dialect: string
  to_dialect: string
}

export interface AltimateCoreExplainParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreCheckParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
  /** Base (pre-change) SQL; when set, core scopes lint findings to those the
   *  change INTRODUCED relative to the base (diff-scoping done in the engine). */
  base_sql?: string
}

export interface AltimateCoreResult {
  success: boolean
  data: Record<string, unknown>
  error?: string
}

// altimate_change start — dbt-pr-review IP params (prompt + parse live in core)
export interface AltimateCoreReviewAiPromptParams {}
export interface AltimateCoreReviewAiParseParams {
  /** Raw LLM response text. */
  text: string
  /** Paths in the diff; findings referencing other files are dropped. */
  valid_files?: string[]
}
export interface AltimateCoreReviewLexicalScanParams {
  /** Added diff lines for one file (reserved-word aliases + dialect operators). */
  added_lines: string[]
}
// altimate_change end

// --- altimate-core Phase 1 (P0) ---

export interface AltimateCoreFixParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
  max_iterations?: number
}

export interface AltimateCorePolicyParams {
  sql: string
  policy_json: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreSemanticsParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreTestgenParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

// --- altimate-core Phase 2 (P1) ---

export interface AltimateCoreEquivalenceParams {
  sql1: string
  sql2: string
  dialect?: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreMigrationParams {
  old_ddl: string
  new_ddl: string
  dialect?: string
}

export interface AltimateCoreSchemaDiffParams {
  schema1_path?: string
  schema2_path?: string
  schema1_context?: Record<string, any>
  schema2_context?: Record<string, any>
}

export interface AltimateCoreRewriteParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreCorrectParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreGradeParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

// --- altimate-core Phase 3 (P2) ---

export interface AltimateCoreClassifyPiiParams {
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreQueryPiiParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreResolveTermParams {
  term: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreColumnLineageParams {
  sql: string
  dialect?: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreTrackLineageParams {
  queries: string[]
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreFormatSqlParams {
  sql: string
  dialect?: string
}

export interface AltimateCoreExtractMetadataParams {
  sql: string
  dialect?: string
}

export interface AltimateCoreCompareQueriesParams {
  left_sql: string
  right_sql: string
  dialect?: string
}

export interface AltimateCoreCompleteToolParams {
  sql: string
  cursor_pos: number
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreOptimizeContextParams {
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreOptimizeForQueryParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCorePruneSchemaParams {
  sql: string
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreImportDdlParams {
  ddl: string
  dialect?: string
}

export interface AltimateCoreExportDdlParams {
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreFingerprintParams {
  schema_path?: string
  schema_context?: Record<string, any>
}

export interface AltimateCoreIntrospectionSqlParams {
  db_type: string
  database: string
  schema_name?: string
}

export interface AltimateCoreParseDbtParams {
  project_dir: string
}

export interface AltimateCoreIsSafeParams {
  sql: string
}

// --- dbt Lineage ---

export interface DbtLineageParams {
  manifest_path: string
  model: string
  dialect?: string
  /** Also return the model's lineage graph (everything upstream and downstream, up to 500 nodes each side). */
  include_graph?: boolean
}

export interface DbtLineageResult {
  model_name: string
  model_unique_id?: string
  compiled_sql?: string
  raw_lineage: Record<string, unknown>
  confidence: string
  confidence_factors: string[]
  /** unique_ids the model depends on (`depends_on.nodes`). */
  upstream?: string[]
  /** The parents a `*` reads whose columns aren't known, by name: the only reason for "low" when set. */
  unexpanded_stars?: string[]
  /** With include_graph: the graph a lineage viewer draws for the model. */
  graph?: import("./dbt/graph").LineageGraph
}

// --- dbt Profile Discovery ---

export interface DbtProfilesParams {
  path?: string
  /** dbt project root directory — used to find project-local profiles.yml */
  projectDir?: string
}

export interface DbtProfileConnection {
  name: string
  type: string
  config: Record<string, unknown>
}

export interface DbtProfilesResult {
  success: boolean
  connections: DbtProfileConnection[]
  connection_count: number
  error?: string
}

// --- Local Schema Sync ---

export interface LocalSchemaSyncParams {
  warehouse: string
  target_path?: string
  schemas?: string[]
  sample_rows?: number
  limit?: number
}

export interface LocalSchemaSyncResult {
  success: boolean
  warehouse?: string
  target_path?: string
  tables_synced: number
  columns_synced: number
  schemas_synced: number
  errors?: string[]
  error?: string
}

// --- Local SQL Test ---

export interface LocalTestParams {
  sql: string
  target_path?: string
  target_dialect?: string
}

export interface LocalTestResult {
  success: boolean
  row_count: number
  columns: string[]
  sample_rows: Record<string, unknown>[]
  transpiled: boolean
  transpile_warnings?: string[]
  error?: string
}

// --- Data Diff ---

export interface DataDiffParams {
  /** Source table name (e.g. "orders", "db.schema.orders") or full SQL query */
  source: string
  /** Target table name or SQL query */
  target: string
  /** Primary key columns that uniquely identify each row */
  key_columns: string[]
  /** Source warehouse connection name */
  source_warehouse?: string
  /** Target warehouse connection name (defaults to source_warehouse) */
  target_warehouse?: string
  /** Extra columns to compare beyond the key */
  extra_columns?: string[]
  /** Algorithm: "auto" | "joindiff" | "hashdiff" | "profile" | "cascade" */
  algorithm?: string
  /** Optional WHERE filter applied to both tables */
  where_clause?: string
  /** Absolute numeric tolerance */
  numeric_tolerance?: number
  /** Timestamp tolerance in milliseconds */
  timestamp_tolerance_ms?: number
  /**
   * Column to partition on before diffing. The table is split into groups by
   * this column and each group is diffed independently. Results are aggregated.
   * Use for large tables where bisection alone is too slow or imprecise.
   *
   * Examples: "l_shipdate" (date column), "l_orderkey" (numeric column)
   */
  partition_column?: string
  /**
   * Granularity for date partition columns: "day" | "week" | "month" | "year".
   * For numeric columns, ignored — use partition_bucket_size instead.
   * Defaults to "month".
   */
  partition_granularity?: "day" | "week" | "month" | "year"
  /**
   * For numeric partition columns: size of each bucket.
   * E.g. 100000 splits l_orderkey into [0, 100000), [100000, 200000), …
   */
  partition_bucket_size?: number
}

export interface PartitionDiffResult {
  /** The partition value (date string or numeric bucket start) */
  partition: string
  /** Source row count in this partition */
  rows_source: number
  /** Target row count in this partition */
  rows_target: number
  /** Total differences found (exclusive + updated) */
  differences: number
  /** "identical" | "differ" | "error" */
  status: "identical" | "differ" | "error"
  error?: string
}

export interface DataDiffResult {
  success: boolean
  steps: number
  outcome?: unknown
  error?: string
  /** Per-partition breakdown when partition_column is used */
  partition_results?: PartitionDiffResult[]
  /** Columns auto-excluded from comparison (audit/timestamp columns like updated_at, created_at) */
  excluded_audit_columns?: string[]
}

// --- Method registry ---

export const BridgeMethods = {
  "sql.execute": {} as { params: SqlExecuteParams; result: SqlExecuteResult },
  "sql.analyze": {} as { params: SqlAnalyzeParams; result: SqlAnalyzeResult },
  "sql.optimize": {} as { params: SqlOptimizeParams; result: SqlOptimizeResult },
  "sql.translate": {} as { params: SqlTranslateParams; result: SqlTranslateResult },
  "sql.explain": {} as { params: SqlExplainParams; result: SqlExplainResult },
  "sql.format": {} as { params: SqlFormatParams; result: SqlFormatResult },
  "sql.fix": {} as { params: SqlFixParams; result: SqlFixResult },
  "sql.autocomplete": {} as { params: SqlAutocompleteParams; result: SqlAutocompleteResult },
  "schema.list": {} as { params: SchemaListParams; result: SchemaListResult },
  "schema.inspect": {} as { params: SchemaInspectParams; result: SchemaInspectResult },
  "schema.index": {} as { params: SchemaIndexParams; result: SchemaIndexResult },
  "schema.search": {} as { params: SchemaSearchParams; result: SchemaSearchResult },
  "schema.cache_status": {} as { params: SchemaCacheStatusParams; result: SchemaCacheStatusResult },
  "lineage.check": {} as { params: LineageCheckParams; result: LineageCheckResult },
  "dbt.run": {} as { params: DbtRunParams; result: DbtRunResult },
  "dbt.manifest": {} as { params: DbtManifestParams; result: DbtManifestResult },
  "dbt.lineage": {} as { params: DbtLineageParams; result: DbtLineageResult },
  "dbt.unit_test_gen": {} as { params: DbtUnitTestGenParams; result: DbtUnitTestGenResult },
  "warehouse.list": {} as { params: WarehouseListParams; result: WarehouseListResult },
  "warehouse.test": {} as { params: WarehouseTestParams; result: WarehouseTestResult },
  "warehouse.add": {} as { params: WarehouseAddParams; result: WarehouseAddResult },
  "warehouse.remove": {} as { params: WarehouseRemoveParams; result: WarehouseRemoveResult },
  "warehouse.discover": {} as { params: Record<string, never>; result: WarehouseDiscoverResult },
  "finops.query_history": {} as { params: QueryHistoryParams; result: QueryHistoryResult },
  "finops.analyze_credits": {} as { params: CreditAnalysisParams; result: CreditAnalysisResult },
  "finops.expensive_queries": {} as { params: ExpensiveQueriesParams; result: ExpensiveQueriesResult },
  "finops.warehouse_advice": {} as { params: WarehouseAdvisorParams; result: WarehouseAdvisorResult },
  "finops.databricks_savings": {} as { params: DatabricksSavingsParams; result: DatabricksSavingsResult },
  "finops.snowflake_savings": {} as { params: SnowflakeSavingsParams; result: SnowflakeSavingsResult },
  "finops.unused_resources": {} as { params: UnusedResourcesParams; result: UnusedResourcesResult },
  "finops.role_grants": {} as { params: RoleGrantsParams; result: RoleGrantsResult },
  "finops.role_hierarchy": {} as { params: RoleHierarchyParams; result: RoleHierarchyResult },
  "finops.user_roles": {} as { params: UserRolesParams; result: UserRolesResult },
  "schema.detect_pii": {} as { params: PiiDetectParams; result: PiiDetectResult },
  "schema.tags": {} as { params: TagsGetParams; result: TagsGetResult },
  "schema.tags_list": {} as { params: TagsListParams; result: TagsListResult },
  "sql.diff": {} as { params: SqlDiffParams; result: SqlDiffResult },
  "sql.rewrite": {} as { params: SqlRewriteParams; result: SqlRewriteResult },
  "sql.schema_diff": {} as { params: SchemaDiffParams; result: SchemaDiffResult },
  // --- dbt discovery ---
  "dbt.profiles": {} as { params: DbtProfilesParams; result: DbtProfilesResult },
  // --- local testing ---
  "local.schema_sync": {} as { params: LocalSchemaSyncParams; result: LocalSchemaSyncResult },
  "local.test": {} as { params: LocalTestParams; result: LocalTestResult },
  // --- data diff ---
  "data.diff": {} as { params: DataDiffParams; result: DataDiffResult },
  // --- altimate-core (existing) ---
  "altimate_core.validate": {} as { params: AltimateCoreValidateParams; result: AltimateCoreResult },
  "altimate_core.lint": {} as { params: AltimateCoreLintParams; result: AltimateCoreResult },
  "altimate_core.safety": {} as { params: AltimateCoreSafetyParams; result: AltimateCoreResult },
  "altimate_core.transpile": {} as { params: AltimateCoreTranspileParams; result: AltimateCoreResult },
  "altimate_core.explain": {} as { params: AltimateCoreExplainParams; result: AltimateCoreResult },
  "altimate_core.check": {} as { params: AltimateCoreCheckParams; result: AltimateCoreResult },
  // altimate_change start — dbt-pr-review IP (prompt + parse) lives in core
  "altimate_core.review_ai_prompt": {} as { params: AltimateCoreReviewAiPromptParams; result: AltimateCoreResult },
  "altimate_core.review_ai_parse": {} as { params: AltimateCoreReviewAiParseParams; result: AltimateCoreResult },
  "altimate_core.review_lexical_scan": {} as {
    params: AltimateCoreReviewLexicalScanParams
    result: AltimateCoreResult
  },
  "altimate_core.grain": {} as {
    params: { sql: string }
    result: AltimateCoreResult
  },
  "altimate_core.source_filters": {} as {
    params: { sql: string }
    result: AltimateCoreResult
  },
  "altimate_core.dbt_config_lint": {} as {
    params: { sql: string }
    result: AltimateCoreResult
  },
  "altimate_core.dbt_config_diff": {} as {
    params: { base_sql: string; head_sql: string }
    result: AltimateCoreResult
  },
  "altimate_core.structural_diff": {} as {
    params: { base_sql: string; head_sql: string }
    result: AltimateCoreResult
  },
  // altimate_change end
  // --- altimate-core Phase 1 (P0) ---
  "altimate_core.fix": {} as { params: AltimateCoreFixParams; result: AltimateCoreResult },
  "altimate_core.policy": {} as { params: AltimateCorePolicyParams; result: AltimateCoreResult },
  "altimate_core.semantics": {} as { params: AltimateCoreSemanticsParams; result: AltimateCoreResult },
  "altimate_core.testgen": {} as { params: AltimateCoreTestgenParams; result: AltimateCoreResult },
  // --- altimate-core Phase 2 (P1) ---
  "altimate_core.equivalence": {} as { params: AltimateCoreEquivalenceParams; result: AltimateCoreResult },
  "altimate_core.migration": {} as { params: AltimateCoreMigrationParams; result: AltimateCoreResult },
  "altimate_core.schema_diff": {} as { params: AltimateCoreSchemaDiffParams; result: AltimateCoreResult },
  "altimate_core.rewrite": {} as { params: AltimateCoreRewriteParams; result: AltimateCoreResult },
  "altimate_core.correct": {} as { params: AltimateCoreCorrectParams; result: AltimateCoreResult },
  "altimate_core.grade": {} as { params: AltimateCoreGradeParams; result: AltimateCoreResult },
  // --- altimate-core Phase 3 (P2) ---
  "altimate_core.classify_pii": {} as { params: AltimateCoreClassifyPiiParams; result: AltimateCoreResult },
  "altimate_core.query_pii": {} as { params: AltimateCoreQueryPiiParams; result: AltimateCoreResult },
  "altimate_core.resolve_term": {} as { params: AltimateCoreResolveTermParams; result: AltimateCoreResult },
  "altimate_core.column_lineage": {} as { params: AltimateCoreColumnLineageParams; result: AltimateCoreResult },
  "altimate_core.track_lineage": {} as { params: AltimateCoreTrackLineageParams; result: AltimateCoreResult },
  "altimate_core.format": {} as { params: AltimateCoreFormatSqlParams; result: AltimateCoreResult },
  "altimate_core.metadata": {} as { params: AltimateCoreExtractMetadataParams; result: AltimateCoreResult },
  "altimate_core.compare": {} as { params: AltimateCoreCompareQueriesParams; result: AltimateCoreResult },
  "altimate_core.complete": {} as { params: AltimateCoreCompleteToolParams; result: AltimateCoreResult },
  "altimate_core.optimize_context": {} as { params: AltimateCoreOptimizeContextParams; result: AltimateCoreResult },
  "altimate_core.optimize_for_query": {} as { params: AltimateCoreOptimizeForQueryParams; result: AltimateCoreResult },
  "altimate_core.prune_schema": {} as { params: AltimateCorePruneSchemaParams; result: AltimateCoreResult },
  "altimate_core.import_ddl": {} as { params: AltimateCoreImportDdlParams; result: AltimateCoreResult },
  "altimate_core.export_ddl": {} as { params: AltimateCoreExportDdlParams; result: AltimateCoreResult },
  "altimate_core.fingerprint": {} as { params: AltimateCoreFingerprintParams; result: AltimateCoreResult },
  "altimate_core.introspection_sql": {} as { params: AltimateCoreIntrospectionSqlParams; result: AltimateCoreResult },
  "altimate_core.parse_dbt": {} as { params: AltimateCoreParseDbtParams; result: AltimateCoreResult },
  "altimate_core.is_safe": {} as { params: AltimateCoreIsSafeParams; result: AltimateCoreResult },
  ping: {} as { params: Record<string, never>; result: { status: string } },
} as const

export type BridgeMethod = keyof typeof BridgeMethods
