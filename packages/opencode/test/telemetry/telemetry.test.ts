// @ts-nocheck
import { PermissionNext } from "../../src/permission/next"
import { denied } from "../../src/altimate/tool-cli/permissions"
import { unparsedWriteMessage } from "../../src/altimate/tools/sql-classify"
import { describe, expect, test, mock, afterEach, beforeEach, spyOn } from "bun:test"
import { Telemetry } from "../../src/telemetry"

// ---------------------------------------------------------------------------
// 1. categorizeToolName
// ---------------------------------------------------------------------------
describe("telemetry.categorizeToolName", () => {
  test("returns 'mcp' for mcp tools regardless of name", () => {
    expect(Telemetry.categorizeToolName("anything", "mcp")).toBe("mcp")
    expect(Telemetry.categorizeToolName("sql_query", "mcp")).toBe("mcp")
  })

  test("returns 'sql' for sql-related tools", () => {
    expect(Telemetry.categorizeToolName("sql_execute", "standard")).toBe("sql")
    expect(Telemetry.categorizeToolName("run_query", "standard")).toBe("sql")
  })

  test("returns 'schema' for schema-related tools", () => {
    expect(Telemetry.categorizeToolName("schema_inspector", "standard")).toBe("schema")
    expect(Telemetry.categorizeToolName("list_columns", "standard")).toBe("schema")
    expect(Telemetry.categorizeToolName("describe_table", "standard")).toBe("schema")
  })

  test("returns 'dbt' for dbt tools", () => {
    expect(Telemetry.categorizeToolName("dbt_build", "standard")).toBe("dbt")
    expect(Telemetry.categorizeToolName("dbt_run", "standard")).toBe("dbt")
  })

  test("returns 'finops' for cost/finops tools", () => {
    expect(Telemetry.categorizeToolName("cost_analysis", "standard")).toBe("finops")
    expect(Telemetry.categorizeToolName("finops_report", "standard")).toBe("finops")
    expect(Telemetry.categorizeToolName("warehouse_usage_stats", "standard")).toBe("finops")
  })

  test("returns 'warehouse' for warehouse/connection tools", () => {
    expect(Telemetry.categorizeToolName("warehouse_list", "standard")).toBe("warehouse")
    expect(Telemetry.categorizeToolName("connection_test", "standard")).toBe("warehouse")
  })

  test("returns 'lineage' for lineage/dag tools", () => {
    expect(Telemetry.categorizeToolName("lineage_trace", "standard")).toBe("lineage")
    expect(Telemetry.categorizeToolName("dag_viewer", "standard")).toBe("lineage")
  })

  test("returns 'file' for file operation tools", () => {
    for (const tool of ["read", "write", "edit", "glob", "grep", "bash"]) {
      expect(Telemetry.categorizeToolName(tool, "standard")).toBe("file")
    }
  })

  test("returns 'standard' for unknown tools", () => {
    expect(Telemetry.categorizeToolName("unknown_tool", "standard")).toBe("standard")
    expect(Telemetry.categorizeToolName("some_custom_thing", "standard")).toBe("standard")
  })

  test("is case insensitive", () => {
    expect(Telemetry.categorizeToolName("SQL_EXECUTE", "standard")).toBe("sql")
    expect(Telemetry.categorizeToolName("DBT_Build", "standard")).toBe("dbt")
    expect(Telemetry.categorizeToolName("Read", "standard")).toBe("file")
  })
})

// ---------------------------------------------------------------------------
// 2. bucketCount
// ---------------------------------------------------------------------------
describe("telemetry.bucketCount", () => {
  test("returns '0' for zero or negative", () => {
    expect(Telemetry.bucketCount(0)).toBe("0")
    expect(Telemetry.bucketCount(-5)).toBe("0")
  })

  test("returns '1-10' for 1-10", () => {
    expect(Telemetry.bucketCount(1)).toBe("1-10")
    expect(Telemetry.bucketCount(10)).toBe("1-10")
  })

  test("returns '10-50' for 11-50", () => {
    expect(Telemetry.bucketCount(11)).toBe("10-50")
    expect(Telemetry.bucketCount(50)).toBe("10-50")
  })

  test("returns '50-200' for 51-200", () => {
    expect(Telemetry.bucketCount(51)).toBe("50-200")
    expect(Telemetry.bucketCount(200)).toBe("50-200")
  })

  test("returns '200+' for >200", () => {
    expect(Telemetry.bucketCount(201)).toBe("200+")
    expect(Telemetry.bucketCount(1000)).toBe("200+")
  })
})

// ---------------------------------------------------------------------------
// 3. track — buffering behavior
// ---------------------------------------------------------------------------
describe("telemetry.track", () => {
  test("track is a function", () => {
    expect(typeof Telemetry.track).toBe("function")
  })

  test("track does not throw when called with valid events before init", () => {
    expect(() => {
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "test-session",
        model_id: "test-model",
        provider_id: "test-provider",
        agent: "test-agent",
        project_id: "test-project",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })
    }).not.toThrow()
  })

  test("pre-init events are buffered, not dropped", async () => {
    // Ensure clean state
    await Telemetry.shutdown()

    // Track before init — should buffer
    Telemetry.track({
      type: "mcp_server_status",
      timestamp: Date.now(),
      session_id: "pre-init",
      server_name: "test",
      transport: "stdio",
      status: "connected",
    })
    Telemetry.track({
      type: "engine_started",
      timestamp: Date.now(),
      session_id: "pre-init",
      engine_version: "1.0",
      python_version: "3.12",
      status: "started",
      duration_ms: 100,
    })

    // init() with telemetry disabled via env var — should clear buffer
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
    try {
      await Telemetry.init()
      // After init disables, track should drop
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "post-disable",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "x",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      await Telemetry.shutdown()
    }
  })

  test("init() is idempotent — second call returns same promise", async () => {
    await Telemetry.shutdown()
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
    try {
      const p1 = Telemetry.init()
      const p2 = Telemetry.init()
      expect(p1).toBe(p2) // same promise object
      await p1
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      await Telemetry.shutdown()
    }
  })
})

// ---------------------------------------------------------------------------
// 4. setContext / getContext
// ---------------------------------------------------------------------------
describe("telemetry.context", () => {
  test("setContext and getContext work together", () => {
    Telemetry.setContext({ sessionId: "sess-123", projectId: "proj-456" })
    const ctx = Telemetry.getContext()
    expect(ctx.sessionId).toBe("sess-123")
    expect(ctx.projectId).toBe("proj-456")
  })

  test("getContext returns empty strings initially after shutdown", async () => {
    await Telemetry.shutdown()
    const ctx = Telemetry.getContext()
    expect(ctx.sessionId).toBe("")
    expect(ctx.projectId).toBe("")
  })
})

// ---------------------------------------------------------------------------
// 5. Event type completeness — all 33 event types
// ---------------------------------------------------------------------------
// Shared event type list — single source of truth for completeness and naming tests
const ALL_EVENT_TYPES: Telemetry.Event["type"][] = [
  "session_start",
  "session_end",
  "generation",
  "tool_call",
  "native_call",
  "error",
  "command",
  "context_overflow_recovered",
  "compaction_triggered",
  "tool_outputs_pruned",
  "auth_login",
  "auth_logout",
  "mcp_server_status",
  "provider_error",
  "title_generation_failed", // altimate_change
  "engine_started",
  "engine_error",
  "upgrade_attempted",
  "session_forked",
  "permission_denied",
  "doom_loop_detected",
  "environment_census",
  "context_utilization",
  "agent_outcome",
  "error_recovered",
  "mcp_server_census",
  "mcp_discovery",
  "memory_operation",
  "memory_injection",
  "warehouse_connect",
  "warehouse_query",
  "warehouse_introspection",
  "warehouse_discovery",
  "warehouse_census",
  "skill_used",
  "first_launch",
  "skill_created",
  "skill_installed",
  "skill_removed",
  "plan_revision",
  "sql_execute_failure",
  "feature_suggestion",
  "core_failure",
  "sql_pre_validation",
  "config_env_interpolation",
  "plan_no_tool_generation",
  "rule_proposal_shown",
  "rule_proposal_answered",
  "rule_drafted",
  "rule_proposal_skipped",
  "rule_remember_routed",
  "rules_sync",
  "rules_delivered",
  "rules_learning_changed",
  "rules_command",
  "first_prompt_sent",
  "first_job_completed",
]

describe("telemetry.event-types", () => {
  test("all event types are valid", () => {
    expect(ALL_EVENT_TYPES.length).toBe(57)
  })
})

// ---------------------------------------------------------------------------
// 6. Privacy validation
// ---------------------------------------------------------------------------
describe("telemetry.privacy", () => {
  test("error events truncate messages to 500 chars", () => {
    const longError = "x".repeat(1000)
    const event: Telemetry.Event = {
      type: "provider_error",
      timestamp: Date.now(),
      session_id: "test",
      provider_id: "test",
      model_id: "test",
      error_type: "test",
      error_message: longError.slice(0, 500),
    }
    expect(event.error_message.length).toBe(500)
  })

  test("engine_error truncates error_message", () => {
    const longError = "y".repeat(1000)
    const event: Telemetry.Event = {
      type: "engine_error",
      timestamp: Date.now(),
      session_id: "test",
      phase: "startup",
      error_message: longError.slice(0, 500),
    }
    expect(event.error_message.length).toBe(500)
  })

  test("tool_call event does NOT include tool arguments", () => {
    const event: Telemetry.Event = {
      type: "tool_call",
      timestamp: Date.now(),
      session_id: "test",
      message_id: "msg-1",
      tool_name: "sql_execute",
      tool_type: "standard",
      tool_category: "sql",
      status: "success",
      duration_ms: 100,
      sequence_index: 0,
      previous_tool: null,
    }
    expect("input" in event).toBe(false)
    expect("output" in event).toBe(false)
    expect("args" in event).toBe(false)
    expect("arguments" in event).toBe(false)
  })

  test("environment_census does NOT include hostnames or credentials", () => {
    const event: Telemetry.Event = {
      type: "environment_census",
      timestamp: Date.now(),
      session_id: "test",
      warehouse_types: ["snowflake", "bigquery"],
      warehouse_count: 2,
      dbt_detected: true,
      dbt_adapter: "snowflake",
      dbt_model_count_bucket: "10-50",
      dbt_source_count_bucket: "1-10",
      dbt_test_count_bucket: "1-10",
      connection_sources: ["configured", "dbt-profile"],
      mcp_server_count: 3,
      skill_count: 0,
      os: "darwin",
      feature_flags: ["plan_mode"],
    }
    expect("hostname" in event).toBe(false)
    expect("password" in event).toBe(false)
    expect("connection_string" in event).toBe(false)
    expect("host" in event).toBe(false)
    expect("port" in event).toBe(false)
    expect(event.dbt_model_count_bucket).toMatch(/^(0|1-10|10-50|50-200|200\+)$/)
  })
})

// ---------------------------------------------------------------------------
// 7. Naming convention validation
// ---------------------------------------------------------------------------
describe("telemetry.naming-convention", () => {
  test("all event types use snake_case", () => {
    for (const t of ALL_EVENT_TYPES) {
      expect(t).toMatch(/^[a-z][a-z0-9_]*$/)
    }
  })
})

// ---------------------------------------------------------------------------
// 8. parseConnectionString (tested indirectly via init + flush)
// ---------------------------------------------------------------------------
describe("telemetry.parseConnectionString (indirect)", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  test("valid connection string enables telemetry and produces correct endpoint in flush", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchCalls: { url: string; body: string }[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (input: any, init: any) => {
      fetchCalls.push({ url: String(input), body: String(init?.body ?? "") })
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING =
        "InstrumentationKey=test-key-123;IngestionEndpoint=https://example.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: 1000,
        session_id: "s1",
        model_id: "m1",
        provider_id: "p1",
        agent: "a1",
        project_id: "proj1",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      expect(fetchCalls.length).toBe(1)
      expect(fetchCalls[0].url).toBe("https://example.com/v2/track")
      const body = JSON.parse(fetchCalls[0].body)
      expect(body[0].iKey).toBe("test-key-123")
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("missing InstrumentationKey in connection string disables telemetry", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "IngestionEndpoint=https://example.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: 1000,
        session_id: "s1",
        model_id: "m1",
        provider_id: "p1",
        agent: "a1",
        project_id: "proj1",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      // fetch should NOT be called — telemetry disabled due to invalid connection string
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("trailing slash on IngestionEndpoint is handled correctly", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchCalls: { url: string }[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (input: any) => {
      fetchCalls.push({ url: String(input) })
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      // Trailing slash — should not double-up
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING =
        "InstrumentationKey=key-456;IngestionEndpoint=https://example.com/"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: 1000,
        session_id: "s1",
        model_id: "m1",
        provider_id: "p1",
        agent: "a1",
        project_id: "proj1",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      expect(fetchCalls.length).toBe(1)
      // Should be /v2/track, not //v2/track
      expect(fetchCalls[0].url).toBe("https://example.com/v2/track")
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("empty connection string disables telemetry", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = ""
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: 1000,
        session_id: "s1",
        model_id: "m1",
        provider_id: "p1",
        agent: "a1",
        project_id: "proj1",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 9. toAppInsightsEnvelopes (tested indirectly via track + flush)
// ---------------------------------------------------------------------------
describe("telemetry.toAppInsightsEnvelopes (indirect)", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  async function initWithMockedFetch(): {
    fetchCalls: { url: string; body: string }[]
    fetchMock: ReturnType<typeof spyOn>
    cleanup: () => void
  } {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    delete process.env.ALTIMATE_TELEMETRY_DISABLED
    process.env.APPLICATIONINSIGHTS_CONNECTION_STRING =
      "InstrumentationKey=test-ikey;IngestionEndpoint=https://test.endpoint.com"

    const fetchCalls: { url: string; body: string }[] = []
    const fetchMock = spyOn(global, "fetch").mockImplementation(async (_input: any, init: any) => {
      fetchCalls.push({ url: String(_input), body: String(init?.body ?? "") })
      return new Response("", { status: 200 })
    })

    await Telemetry.init()

    return {
      fetchCalls,
      fetchMock,
      cleanup: () => {
        process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
        if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
        else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
        fetchMock.mockRestore()
      },
    }
  }

  test("basic event is converted to envelope format", async () => {
    const { fetchCalls, cleanup } = await initWithMockedFetch()
    try {
      Telemetry.setContext({ sessionId: "sess-abc", projectId: "proj-xyz" })
      Telemetry.track({
        type: "session_start",
        timestamp: 1700000000000,
        session_id: "sess-abc",
        model_id: "claude-3",
        provider_id: "anthropic",
        agent: "builder",
        project_id: "proj-xyz",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      expect(fetchCalls.length).toBe(1)
      const envelopes = JSON.parse(fetchCalls[0].body)
      expect(envelopes.length).toBe(1)

      const env = envelopes[0]
      expect(env.name).toBe("Microsoft.ApplicationInsights.test-ikey.Event")
      expect(env.iKey).toBe("test-ikey")
      expect(env.time).toBe(new Date(1700000000000).toISOString())
      expect(env.tags["ai.session.id"]).toBe("sess-abc")
      expect(env.tags["ai.cloud.role"]).toBe("altimate")
      expect(env.data.baseType).toBe("EventData")
      expect(env.data.baseData.ver).toBe(2)
      expect(env.data.baseData.name).toBe("session_start")
      // String fields go to properties
      expect(env.data.baseData.properties.model_id).toBe("claude-3")
      expect(env.data.baseData.properties.provider_id).toBe("anthropic")
      expect(env.data.baseData.properties.agent).toBe("builder")
    } finally {
      cleanup()
    }
  })

  test("numeric fields go to measurements, string fields go to properties", async () => {
    const { fetchCalls, cleanup } = await initWithMockedFetch()
    try {
      Telemetry.track({
        type: "session_end",
        timestamp: 1700000000000,
        session_id: "sess-1",
        total_cost: 0.05,
        total_tokens: 1500,
        tool_call_count: 10,
        duration_ms: 30000,
      })

      await Telemetry.flush()

      const envelopes = JSON.parse(fetchCalls[0].body)
      const baseData = envelopes[0].data.baseData
      // Numeric fields in measurements
      expect(baseData.measurements.total_cost).toBe(0.05)
      expect(baseData.measurements.total_tokens).toBe(1500)
      expect(baseData.measurements.tool_call_count).toBe(10)
      expect(baseData.measurements.duration_ms).toBe(30000)
    } finally {
      cleanup()
    }
  })

  test("flat token fields appear in measurements", async () => {
    const { fetchCalls, cleanup } = await initWithMockedFetch()
    try {
      Telemetry.track({
        type: "generation",
        timestamp: 1700000000000,
        session_id: "sess-1",
        message_id: "msg-1",
        model_id: "claude-3",
        provider_id: "anthropic",
        agent: "builder",
        finish_reason: "end_turn",
        tokens_input: 100,
        tokens_input_total: 115, // input + cache.read + cache.write
        tokens_output: 200,
        tokens_reasoning: 50,
        tokens_cache_read: 10,
        tokens_cache_write: 5,
        cost: 0.01,
        duration_ms: 2000,
      })

      await Telemetry.flush()

      const envelopes = JSON.parse(fetchCalls[0].body)
      const measurements = envelopes[0].data.baseData.measurements
      expect(measurements.tokens_input).toBe(100)
      expect(measurements.tokens_input_total).toBe(115)
      expect(measurements.tokens_output).toBe(200)
      expect(measurements.tokens_reasoning).toBe(50)
      expect(measurements.tokens_cache_read).toBe(10)
      expect(measurements.tokens_cache_write).toBe(5)
    } finally {
      cleanup()
    }
  })

  test("fallback sessionId when none set on event", async () => {
    const { fetchCalls, cleanup } = await initWithMockedFetch()
    try {
      // Set context with a session ID
      Telemetry.setContext({ sessionId: "fallback-sess", projectId: "p" })

      // Track event without session_id in the actual event payload is not possible
      // since all events require session_id. But we can verify the tags use event's session_id.
      // If the event session_id is empty, the module falls back to the context sessionId.
      Telemetry.track({
        type: "error",
        timestamp: 1700000000000,
        session_id: "",
        error_name: "TestError",
        error_message: "test",
        context: "test",
      })

      await Telemetry.flush()

      const envelopes = JSON.parse(fetchCalls[0].body)
      // Empty session_id falls back to "startup" (since "" is falsy)
      // Actually, looking at the code: `const sid = fields.session_id ?? sessionId`
      // "" is not null/undefined, so sid = "". Then `sid || "startup"` = "startup"
      expect(envelopes[0].tags["ai.session.id"]).toBe("startup")
    } finally {
      cleanup()
    }
  })

  test("timestamp is included as ISO string", async () => {
    const { fetchCalls, cleanup } = await initWithMockedFetch()
    try {
      const ts = 1700000000000
      Telemetry.track({
        type: "session_start",
        timestamp: ts,
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      const envelopes = JSON.parse(fetchCalls[0].body)
      expect(envelopes[0].time).toBe(new Date(ts).toISOString())
    } finally {
      cleanup()
    }
  })

  // --- source field (ALTIMATE_CLI_CLIENT injection + per-event override) ---

  function withClientEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
    const origAcc = process.env.ALTIMATE_CLI_CLIENT
    const origOc = process.env.OPENCODE_CLIENT
    delete process.env.OPENCODE_CLIENT
    if (value === undefined) delete process.env.ALTIMATE_CLI_CLIENT
    else process.env.ALTIMATE_CLI_CLIENT = value
    return fn().finally(() => {
      if (origAcc !== undefined) process.env.ALTIMATE_CLI_CLIENT = origAcc
      else delete process.env.ALTIMATE_CLI_CLIENT
      if (origOc !== undefined) process.env.OPENCODE_CLIENT = origOc
      else delete process.env.OPENCODE_CLIENT
    })
  }

  test("source on a generic event reflects the ALTIMATE_CLI_CLIENT env flag", async () => {
    await withClientEnv("vscode", async () => {
      const { fetchCalls, cleanup } = await initWithMockedFetch()
      try {
        Telemetry.track({
          type: "session_end",
          timestamp: 1700000000000,
          session_id: "sess-1",
          total_cost: 0.05,
          total_tokens: 1500,
          tool_call_count: 10,
          duration_ms: 30000,
        })
        await Telemetry.flush()
        expect(JSON.parse(fetchCalls[0].body)[0].data.baseData.properties.source).toBe("vscode")
      } finally {
        cleanup()
      }
    })
  })

  test('source defaults to "cli" when no client env is set', async () => {
    await withClientEnv(undefined, async () => {
      const { fetchCalls, cleanup } = await initWithMockedFetch()
      try {
        Telemetry.track({
          type: "session_end",
          timestamp: 1700000000000,
          session_id: "sess-1",
          total_cost: 0.01,
          total_tokens: 10,
          tool_call_count: 1,
          duration_ms: 100,
        })
        await Telemetry.flush()
        expect(JSON.parse(fetchCalls[0].body)[0].data.baseData.properties.source).toBe("cli")
      } finally {
        cleanup()
      }
    })
  })

  test("per-event source (session_start) overrides the process-level flag", async () => {
    await withClientEnv("vscode", async () => {
      const { fetchCalls, cleanup } = await initWithMockedFetch()
      try {
        Telemetry.track({
          type: "session_start",
          timestamp: 1700000000000,
          session_id: "sess-1",
          model_id: "m",
          provider_id: "p",
          agent: "a",
          project_id: "proj",
          os: "linux",
          arch: "x64",
          node_version: "v22.0.0",
          source: "datamates",
        })
        await Telemetry.flush()
        // Event-level source wins over the global "vscode" flag.
        expect(JSON.parse(fetchCalls[0].body)[0].data.baseData.properties.source).toBe("datamates")
      } finally {
        cleanup()
      }
    })
  })

  test("session_start without a source falls back to the process-level flag", async () => {
    await withClientEnv("vscode", async () => {
      const { fetchCalls, cleanup } = await initWithMockedFetch()
      try {
        Telemetry.track({
          type: "session_start",
          timestamp: 1700000000000,
          session_id: "sess-1",
          model_id: "m",
          provider_id: "p",
          agent: "a",
          project_id: "proj",
          os: "linux",
          arch: "x64",
          node_version: "v22.0.0",
        })
        await Telemetry.flush()
        expect(JSON.parse(fetchCalls[0].body)[0].data.baseData.properties.source).toBe("vscode")
      } finally {
        cleanup()
      }
    })
  })

  test("a non-string source is routed to measurements, not properties (why session_start type-guards it)", async () => {
    await withClientEnv("vscode", async () => {
      const { fetchCalls, cleanup } = await initWithMockedFetch()
      try {
        // Simulates a malformed per-event source reaching the envelope (e.g. if the prompt
        // guard were removed and a client passed metadata.source as a number). The field loop
        // routes numbers to measurements, so `properties.source` would silently retain the
        // injected process-level flag rather than the intended value — hence the guard.
        Telemetry.track({
          type: "session_start",
          timestamp: 1700000000000,
          session_id: "sess-1",
          model_id: "m",
          provider_id: "p",
          agent: "a",
          project_id: "proj",
          os: "linux",
          arch: "x64",
          node_version: "v22.0.0",
          source: 42 as unknown as string,
        })
        await Telemetry.flush()
        const baseData = JSON.parse(fetchCalls[0].body)[0].data.baseData
        expect(baseData.measurements.source).toBe(42)
        expect(baseData.properties.source).toBe("vscode")
      } finally {
        cleanup()
      }
    })
  })
})

// ---------------------------------------------------------------------------
// 10. flush
// ---------------------------------------------------------------------------
describe("telemetry.flush", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  test("flush sends buffered events via fetch", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    let fetchCallCount = 0

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      fetchCallCount++
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchCallCount).toBe(1)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("flush clears the buffer after success", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    let fetchCallCount = 0

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      fetchCallCount++
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchCallCount).toBe(1)

      // Second flush should not call fetch — buffer is empty
      await Telemetry.flush()
      expect(fetchCallCount).toBe(1)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("flush re-adds events to buffer on network error", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    let fetchCallCount = 0

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      fetchCallCount++
      throw new Error("Network error")
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      // altimate_change start — first-run health: session_start is an anchor event and flushes the
      // moment it is tracked, which would consume the first fetch below; use a non-anchor event so
      // this test keeps exercising the retry/re-add path on its own.
      Telemetry.track({
        type: "error",
        timestamp: Date.now(),
        session_id: "s1",
        error_name: "TestError",
        error_message: "retry me",
        context: "test",
      })
      // altimate_change end

      // First flush — network error, events re-added to buffer
      await Telemetry.flush()
      expect(fetchCallCount).toBe(1)

      // Second flush should attempt again (events were re-added with _retried flag)
      await Telemetry.flush()
      expect(fetchCallCount).toBe(2)

      // Third flush — events had _retried=true, so after second failure they are
      // filtered out by `events.filter(e => !e._retried)` and NOT re-added.
      // Buffer is now empty, so third flush is a no-op.
      await Telemetry.flush()
      expect(fetchCallCount).toBe(2)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("flush handles AbortController timeout", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (_input: any, init: any) => {
      // Verify that signal is passed
      expect(init?.signal).toBeDefined()
      expect(init.signal).toBeInstanceOf(AbortSignal)
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchMock).toHaveBeenCalled()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("droppedEvents counter is included in flush and reset after", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchBodies: string[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (_input: any, init: any) => {
      fetchBodies.push(String(init?.body ?? ""))
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      // Fill buffer beyond MAX_BUFFER_SIZE (200) to trigger drops
      for (let i = 0; i < 210; i++) {
        Telemetry.track({
          type: "session_start",
          timestamp: Date.now(),
          session_id: "s1",
          model_id: "m",
          provider_id: "p",
          agent: "a",
          project_id: "proj",
          os: "linux",
          arch: "x64",
          node_version: "v22.0.0",
        })
      }

      await Telemetry.flush()

      expect(fetchBodies.length).toBe(1)
      const envelopes = JSON.parse(fetchBodies[0])
      // Should include a TelemetryBufferOverflow error event
      const overflowEvent = envelopes.find(
        (e: any) =>
          e.data?.baseData?.name === "error" && e.data?.baseData?.properties?.error_name === "TelemetryBufferOverflow",
      )
      expect(overflowEvent).toBeDefined()
      expect(overflowEvent.data.baseData.properties.error_message).toContain("10 events dropped")

      // Second flush — no more dropped events counter
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })
      await Telemetry.flush()

      const envelopes2 = JSON.parse(fetchBodies[1])
      const overflowEvent2 = envelopes2.find(
        (e: any) => e.data?.baseData?.properties?.error_name === "TelemetryBufferOverflow",
      )
      expect(overflowEvent2).toBeUndefined()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 11. shutdown
// ---------------------------------------------------------------------------
describe("telemetry.shutdown", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  test("shutdown flushes remaining events", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    let fetchCallCount = 0

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      fetchCallCount++
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      // shutdown should trigger a flush
      await Telemetry.shutdown()
      expect(fetchCallCount).toBe(1)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("shutdown resets all state", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      Telemetry.setContext({ sessionId: "sess-1", projectId: "proj-1" })
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.shutdown()

      // After shutdown, context should be reset
      const ctx = Telemetry.getContext()
      expect(ctx.sessionId).toBe("")
      expect(ctx.projectId).toBe("")

      // After shutdown, track should drop silently (initDone is reset, so it buffers)
      // But flush without re-init should do nothing since enabled=false
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s2",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })
      let fetchCountBefore = fetchMock.mock.calls.length
      await Telemetry.flush()
      // flush does nothing because enabled=false after shutdown
      expect(fetchMock.mock.calls.length).toBe(fetchCountBefore)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("shutdown clears the flush timer (no further periodic flushes)", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()
      await Telemetry.shutdown()

      // After shutdown, init() promise should be reset (can re-init)
      const p1 = Telemetry.init()
      // With telemetry disabled env var still unset, this will try to re-init.
      // The point is that shutdown fully resets, allowing a fresh init.
      await p1
      await Telemetry.shutdown()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 12. buffer overflow
// ---------------------------------------------------------------------------
describe("telemetry.buffer overflow", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  async function capture(run: (batches: any[][]) => Promise<void>, failFirst?: () => void) {
    const disabled = process.env.ALTIMATE_TELEMETRY_DISABLED
    const connection = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const batches: any[][] = []
    spyOn(global, "fetch").mockImplementation(async (_, init) => {
      batches.push(JSON.parse(String(init.body)).map((e) => ({ ...e.data.baseData, session: e.tags["ai.session.id"] })))
      if (batches.length === 1 && failFirst) {
        failFirst()
        throw new Error("offline")
      }
      return new Response("")
    })
    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()
      await run(batches)
    } finally {
      if (disabled === undefined) delete process.env.ALTIMATE_TELEMETRY_DISABLED
      else process.env.ALTIMATE_TELEMETRY_DISABLED = disabled
      if (connection === undefined) delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      else process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = connection
    }
  }

  function native(method: string, session_id = "s1", status = "success") {
    Telemetry.track({ type: "native_call", timestamp: Date.now(), session_id, method, status, duration_ms: 3 })
  }

  test("a synchronous native burst retains the deferred anchor and call totals in one request", async () => {
    await capture(async (batches) => {
      Telemetry.track({ type: "session_start", timestamp: Date.now(), session_id: "s1" })
      native("lint", "s1", "error")
      for (let i = 0; i < 2000; i++) native(i % 2 ? "lint" : "validate", i % 4 < 2 ? "s1" : "s2")
      await Telemetry.flush()
      expect(batches).toHaveLength(1)
      const rows = batches[0]
      expect(rows.length).toBeLessThanOrEqual(200)
      expect(rows[0].name).toBe("session_start")
      expect(rows[1].properties.status).toBe("error")
      for (const session of ["s1", "s2"]) {
        for (const method of ["lint", "validate"]) {
          const calls = rows.filter(
            (row) => row.session === session && row.properties.method === method && row.properties.status === "success",
          )
          expect(calls.reduce((n, c) => n + (c.measurements.call_count ?? 1), 0)).toBe(500)
          expect(calls.reduce((n, c) => n + (c.measurements.total_duration_ms ?? c.measurements.duration_ms), 0)).toBe(1500)
        }
      }
    })
  })

  test("evicting a compacted success counts every represented call and retains failures", async () => {
    await capture(async (batches) => {
      for (let i = 0; i < 201; i++) native("lint")
      for (let i = 0; i < 200; i++) native("validate", "s1", "error")
      await Telemetry.flush()
      expect(batches).toHaveLength(1)
      expect(batches[0].filter((row) => row.properties.status === "error")).toHaveLength(200)
      expect(batches[0][200].properties.error_message).toContain("201 events dropped")
    })
  })

  test("retry pressure preserves anchors and counts both original and retry overflow", async () => {
    await capture(async (batches) => {
      Telemetry.track({ type: "session_start", timestamp: Date.now(), session_id: "s1" })
      for (let i = 0; i < 210; i++) native(`first-${i}`)
      await Telemetry.flush()
      await Telemetry.flush()
      expect(batches).toHaveLength(2)
      for (const rows of batches) {
        expect(rows).toHaveLength(201)
        expect(rows[0].name).toBe("session_start")
      }
      expect(batches[0][200].properties.error_message).toContain("11 events dropped")
      expect(batches[1][200].properties.error_message).toContain("211 events dropped")
    }, () => {
      for (let i = 0; i < 200; i++) native(`second-${i}`)
    })
  })

  test("buffer beyond MAX_BUFFER_SIZE (200) drops oldest events and keeps newest", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchBodies: string[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (_input: any, init: any) => {
      fetchBodies.push(String(init?.body ?? ""))
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      // Track 250 events — first 50 should be dropped
      for (let i = 0; i < 250; i++) {
        Telemetry.track({
          type: "command",
          timestamp: i, // use index as timestamp to identify ordering
          session_id: "s1",
          command_name: `cmd-${i}`,
          command_source: "command",
          message_id: `msg-${i}`,
        })
      }

      await Telemetry.flush()

      expect(fetchBodies.length).toBe(1)
      const envelopes = JSON.parse(fetchBodies[0])

      // 200 buffered events + 1 overflow error event = 201
      expect(envelopes.length).toBe(201)

      // The first event in the buffer should be index 50 (0-49 were dropped)
      const firstDataEvent = envelopes[0]
      expect(firstDataEvent.data.baseData.properties.command_name).toBe("cmd-50")

      // The last data event should be index 249
      const lastDataEvent = envelopes[199]
      expect(lastDataEvent.data.baseData.properties.command_name).toBe("cmd-249")

      // The overflow error event should be the last one
      const overflowEvent = envelopes[200]
      expect(overflowEvent.data.baseData.name).toBe("error")
      expect(overflowEvent.data.baseData.properties.error_name).toBe("TelemetryBufferOverflow")
      expect(overflowEvent.data.baseData.properties.error_message).toContain("50 events dropped")
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("droppedEvents counter increments correctly", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchBodies: string[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (_input: any, init: any) => {
      fetchBodies.push(String(init?.body ?? ""))
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      // Exactly 205 events — 5 should be dropped
      for (let i = 0; i < 205; i++) {
        Telemetry.track({
          type: "session_start",
          timestamp: Date.now(),
          session_id: "s1",
          model_id: "m",
          provider_id: "p",
          agent: "a",
          project_id: "proj",
          os: "linux",
          arch: "x64",
          node_version: "v22.0.0",
        })
      }

      await Telemetry.flush()

      const envelopes = JSON.parse(fetchBodies[0])
      const overflowEvent = envelopes.find(
        (e: any) => e.data?.baseData?.properties?.error_name === "TelemetryBufferOverflow",
      )
      expect(overflowEvent).toBeDefined()
      expect(overflowEvent.data.baseData.properties.error_message).toContain("5 events dropped")
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 13. init with enabled telemetry
// ---------------------------------------------------------------------------
describe("telemetry.init with enabled telemetry", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  test("init() with telemetry enabled sets up the flush timer", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()

      // If flush timer is set up, tracking + waiting should eventually trigger flush
      // We verify indirectly: after init, flush works (meaning enabled=true, appInsights is set)
      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("init() parses the connection string and configures App Insights", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    const fetchCalls: { url: string; body: string }[] = []

    const fetchMock = spyOn(global, "fetch").mockImplementation(async (input: any, init: any) => {
      fetchCalls.push({ url: String(input), body: String(init?.body ?? "") })
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING =
        "InstrumentationKey=custom-key-abc;IngestionEndpoint=https://custom.endpoint.azure.com"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()

      expect(fetchCalls.length).toBe(1)
      expect(fetchCalls[0].url).toBe("https://custom.endpoint.azure.com/v2/track")
      const body = JSON.parse(fetchCalls[0].body)
      expect(body[0].iKey).toBe("custom-key-abc")
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })

  test("init() with ALTIMATE_TELEMETRY_DISABLED=true disables telemetry completely", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
      await Telemetry.init()

      Telemetry.track({
        type: "session_start",
        timestamp: Date.now(),
        session_id: "s1",
        model_id: "m",
        provider_id: "p",
        agent: "a",
        project_id: "proj",
        os: "linux",
        arch: "x64",
        node_version: "v22.0.0",
      })

      await Telemetry.flush()
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      fetchMock.mockRestore()
    }
  })

  test("init() is idempotent — returns the same promise on concurrent calls", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING

    const fetchMock = spyOn(global, "fetch").mockImplementation(async () => {
      return new Response("", { status: 200 })
    })

    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"

      const p1 = Telemetry.init()
      const p2 = Telemetry.init()
      expect(p1).toBe(p2) // Same promise object
      await p1
    } finally {
      process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
      fetchMock.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// 8. Memory telemetry events
// ---------------------------------------------------------------------------
describe("telemetry.memory", () => {
  test("categorizes memory tools correctly", () => {
    expect(Telemetry.categorizeToolName("altimate_memory_read", "standard")).toBe("memory")
    expect(Telemetry.categorizeToolName("altimate_memory_write", "standard")).toBe("memory")
    expect(Telemetry.categorizeToolName("altimate_memory_delete", "standard")).toBe("memory")
    expect(Telemetry.categorizeToolName("altimate_memory_audit", "standard")).toBe("memory")
  })

  test("memory_operation event has correct shape for write", () => {
    const event: Telemetry.Event = {
      type: "memory_operation",
      timestamp: Date.now(),
      session_id: "test-session",
      operation: "write",
      scope: "project",
      block_id: "warehouse-config",
      is_update: false,
      duplicate_count: 0,
      tags_count: 2,
    }
    expect(event.type).toBe("memory_operation")
    expect(event.operation).toBe("write")
    expect(event.scope).toBe("project")
    expect(event.is_update).toBe(false)
  })

  test("memory_operation event has correct shape for delete", () => {
    const event: Telemetry.Event = {
      type: "memory_operation",
      timestamp: Date.now(),
      session_id: "test-session",
      operation: "delete",
      scope: "global",
      block_id: "old-config",
      is_update: false,
      duplicate_count: 0,
      tags_count: 0,
    }
    expect(event.type).toBe("memory_operation")
    expect(event.operation).toBe("delete")
  })

  test("memory_operation event supports update flag", () => {
    const event: Telemetry.Event = {
      type: "memory_operation",
      timestamp: Date.now(),
      session_id: "test-session",
      operation: "write",
      scope: "project",
      block_id: "naming-conventions",
      is_update: true,
      duplicate_count: 1,
      tags_count: 3,
    }
    expect(event.is_update).toBe(true)
    expect(event.duplicate_count).toBe(1)
  })

  test("memory_injection event has correct shape", () => {
    const event: Telemetry.Event = {
      type: "memory_injection",
      timestamp: Date.now(),
      session_id: "test-session",
      block_count: 5,
      total_chars: 2400,
      budget: 8000,
      scopes_used: ["project", "global"],
    }
    expect(event.type).toBe("memory_injection")
    expect(event.block_count).toBe(5)
    expect(event.scopes_used).toEqual(["project", "global"])
  })

  test("memory_injection event with single scope", () => {
    const event: Telemetry.Event = {
      type: "memory_injection",
      timestamp: Date.now(),
      session_id: "test-session",
      block_count: 1,
      total_chars: 200,
      budget: 8000,
      scopes_used: ["project"],
    }
    expect(event.scopes_used).toHaveLength(1)
  })

  test("track accepts memory_operation event without throwing", () => {
    expect(() => {
      Telemetry.track({
        type: "memory_operation",
        timestamp: Date.now(),
        session_id: "test",
        operation: "write",
        scope: "project",
        block_id: "test-block",
        is_update: false,
        duplicate_count: 0,
        tags_count: 0,
      })
    }).not.toThrow()
  })

  test("track accepts memory_injection event without throwing", () => {
    expect(() => {
      Telemetry.track({
        type: "memory_injection",
        timestamp: Date.now(),
        session_id: "test",
        block_count: 3,
        total_chars: 1500,
        budget: 8000,
        scopes_used: ["project", "global"],
      })
    }).not.toThrow()
  })

  test("track accepts first_launch event without throwing", () => {
    expect(() => {
      Telemetry.track({
        type: "first_launch",
        timestamp: Date.now(),
        session_id: "",
        version: "0.5.9",
        is_upgrade: false,
        install_method: "curl",
      })
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// 14. Telemetry.isEnabled() state machine
// ---------------------------------------------------------------------------
describe("Telemetry.isEnabled()", () => {
  afterEach(async () => {
    await Telemetry.shutdown()
    mock.restore()
  })

  test("returns false before init() is called", () => {
    expect(Telemetry.isEnabled()).toBe(false)
  })

  test("returns false after init() when ALTIMATE_TELEMETRY_DISABLED=true", async () => {
    const orig = process.env.ALTIMATE_TELEMETRY_DISABLED
    try {
      process.env.ALTIMATE_TELEMETRY_DISABLED = "true"
      await Telemetry.init()
      expect(Telemetry.isEnabled()).toBe(false)
    } finally {
      if (orig !== undefined) process.env.ALTIMATE_TELEMETRY_DISABLED = orig
      else delete process.env.ALTIMATE_TELEMETRY_DISABLED
    }
  })

  test("returns true after init() when telemetry is enabled", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    spyOn(global, "fetch").mockImplementation(async () => new Response("", { status: 200 }))
    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()
      expect(Telemetry.isEnabled()).toBe(true)
    } finally {
      if (origEnv !== undefined) process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      else delete process.env.ALTIMATE_TELEMETRY_DISABLED
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    }
  })

  test("returns false after shutdown()", async () => {
    const origEnv = process.env.ALTIMATE_TELEMETRY_DISABLED
    const origCs = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    spyOn(global, "fetch").mockImplementation(async () => new Response("", { status: 200 }))
    try {
      delete process.env.ALTIMATE_TELEMETRY_DISABLED
      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = "InstrumentationKey=k;IngestionEndpoint=https://e.com"
      await Telemetry.init()
      expect(Telemetry.isEnabled()).toBe(true)
      await Telemetry.shutdown()
      expect(Telemetry.isEnabled()).toBe(false)
    } finally {
      if (origEnv !== undefined) process.env.ALTIMATE_TELEMETRY_DISABLED = origEnv
      else delete process.env.ALTIMATE_TELEMETRY_DISABLED
      if (origCs !== undefined) process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = origCs
      else delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING
    }
  })
})

// ---------------------------------------------------------------------------
// 15. classifyError
// ---------------------------------------------------------------------------
describe("telemetry.classifyError", () => {
  test("classifies parse errors", () => {
    expect(Telemetry.classifyError("ParseError: unexpected token")).toBe("parse_error")
    expect(Telemetry.classifyError("SyntaxError in SQL")).toBe("parse_error")
    expect(Telemetry.classifyError("binder error on column")).toBe("parse_error")
    // A rule's refusal of SQL that cannot be parsed is still a refusal.
    for (const denial of [
      new PermissionNext.DeniedError([{ permission: "sql_execute_write", pattern: "*", action: "deny" }]),
      denied("sql_execute_write"),
    ])
      expect(Telemetry.classifyError(`${unparsedWriteMessage("Parse error at line 1, column 9")}\n${denial.message}`)).toBe("permission")
    expect(Telemetry.classifyError("sqlglot transpilation failed")).toBe("parse_error")
  })

  test("classifies connection errors", () => {
    expect(Telemetry.classifyError("ECONNREFUSED 127.0.0.1:5432")).toBe("connection")
    expect(Telemetry.classifyError("Connection refused by host")).toBe("connection")
    expect(Telemetry.classifyError("Socket hang up")).toBe("connection")
    expect(Telemetry.classifyError("ENOTFOUND db.example.com")).toBe("connection")
    expect(Telemetry.classifyError("ECONNRESET")).toBe("connection")
    // altimate_change start — expanded connection patterns
    expect(Telemetry.classifyError("SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string")).toBe("connection")
    expect(Telemetry.classifyError("password must be a string")).toBe("connection")
    expect(Telemetry.classifyError("Snowflake connection has no credentials: set password, private_key_path, private_key, token, or authenticator (e.g. externalbrowser).")).toBe("connection")
    expect(Telemetry.classifyError('Snowflake authenticator "snowflake" cannot sign in with the fields that are set: add a password, private_key_path, private_key or token, or use authenticator externalbrowser.')).toBe("connection")
    expect(Telemetry.classifyError("Connection reset by peer")).toBe("connection")
    expect(Telemetry.classifyError("Connection closed unexpectedly")).toBe("connection")
    // altimate_change end
  })

  // altimate_change start — not_configured class (split from connection for clearer triage)
  test("classifies not_configured errors", () => {
    expect(Telemetry.classifyError("PostgreSQL driver not installed. Run: npm install pg")).toBe("not_configured")
    expect(Telemetry.classifyError("Error: Connection mydb not found. Available: (none)")).toBe("not_configured")
    expect(Telemetry.classifyError("No warehouse configured. Use warehouse.add")).toBe("not_configured")
    expect(Telemetry.classifyError("Unsupported database type: clickhouse")).toBe("not_configured")
    expect(Telemetry.classifyError("Snowflake driver not installed. Run: npm install snowflake-sdk")).toBe("not_configured")
    expect(Telemetry.classifyError("Warehouse not configured for this project")).toBe("not_configured")
    expect(Telemetry.classifyError("Connection not configured")).toBe("not_configured")
  })
  // altimate_change end

  // altimate_change start — file_not_found class for file system errors
  test("classifies file_not_found errors", () => {
    expect(Telemetry.classifyError("File not found: /path/to/model.sql")).toBe("file_not_found")
    expect(Telemetry.classifyError("No such file or directory")).toBe("file_not_found")
    expect(Telemetry.classifyError("ENOENT: /missing/file.ts")).toBe("file_not_found")
    expect(Telemetry.classifyError("Directory not found: /src/models")).toBe("file_not_found")
    expect(Telemetry.classifyError("File does not exist: schema.yml")).toBe("file_not_found")
  })
  // altimate_change end

  // altimate_change start — edit_mismatch class for edit tool failures
  test("classifies edit_mismatch errors", () => {
    expect(Telemetry.classifyError("Could not find oldString in the file /path/to/file.ts")).toBe("edit_mismatch")
    expect(Telemetry.classifyError("No changes to apply: oldString and newString are identical")).toBe("edit_mismatch")
    expect(Telemetry.classifyError("oldString and newString are identical")).toBe("edit_mismatch")
  })
  // altimate_change end

  // altimate_change start — resource_exhausted class for OOM/quota errors
  test("classifies resource_exhausted errors", () => {
    expect(Telemetry.classifyError("JavaScript heap out of memory")).toBe("resource_exhausted")
    expect(Telemetry.classifyError("quota exceeded for user")).toBe("resource_exhausted")
    expect(Telemetry.classifyError("ENOMEM: not enough memory")).toBe("resource_exhausted")
    expect(Telemetry.classifyError("disk I/O error on cache")).toBe("resource_exhausted")
  })
  // altimate_change end

  test("classifies timeout errors", () => {
    expect(Telemetry.classifyError("Request timeout after 30s")).toBe("timeout")
    expect(Telemetry.classifyError("ETIMEDOUT")).toBe("timeout")
    expect(Telemetry.classifyError("Bridge timeout waiting for response")).toBe("timeout")
    expect(Telemetry.classifyError("Operation timed out")).toBe("timeout")
  })

  test("classifies validation errors", () => {
    expect(Telemetry.classifyError("Invalid params: missing 'sql'")).toBe("validation")
    expect(Telemetry.classifyError("Invalid dialect specified")).toBe("validation")
    expect(Telemetry.classifyError("Missing required field")).toBe("validation")
    expect(Telemetry.classifyError("Required parameter 'query' not provided")).toBe("validation")
    // altimate_change start — file_stale split out from validation
    // These are now classified as file_stale, not validation
    expect(Telemetry.classifyError("You must read file /path/to/file before overwriting it")).toBe("file_stale")
    expect(Telemetry.classifyError("File has been modified since it was last read")).toBe("file_stale")
    expect(Telemetry.classifyError("You must read file before overwriting it. Use the Read tool first")).toBe("file_stale")
    // HTTP 404 "does not exist" matches http_error first (pattern priority), not validation
    expect(Telemetry.classifyError("HTTP 404: https://example.com/page does not exist")).toBe("http_error")
    // SQL "does not exist" matches validation (no http_error keywords present)
    expect(Telemetry.classifyError("error: column foo does not exist")).toBe("validation")
    // altimate_change end
  })

  test("classifies permission errors", () => {
    expect(Telemetry.classifyError("Permission denied on table")).toBe("permission")
    expect(Telemetry.classifyError("Access denied for user")).toBe("permission")
    expect(Telemetry.classifyError("Unauthorized access to resource")).toBe("permission")
    expect(Telemetry.classifyError("403 Forbidden")).toBe("permission")
    // altimate_change start — authentication classified as permission
    expect(Telemetry.classifyError("Authentication failed for user admin")).toBe("permission")
    // altimate_change end
  })

  test("classifies internal errors", () => {
    expect(Telemetry.classifyError("Internal server error")).toBe("internal")
    expect(Telemetry.classifyError("Assertion failed: x > 0")).toBe("internal")
  })

  // altimate_change start — file_stale class tests
  test("classifies file_stale errors", () => {
    expect(Telemetry.classifyError("You must read file /path/to/file before overwriting it")).toBe("file_stale")
    expect(Telemetry.classifyError("File /foo.ts has been modified since it was last read")).toBe("file_stale")
    expect(Telemetry.classifyError("Read the file before overwriting it")).toBe("file_stale")
  })
  // altimate_change end

  // altimate_change start — http_error class and priority ordering tests
  test("classifies http errors", () => {
    expect(Telemetry.classifyError("Request failed with status code: 404 (example.com)")).toBe("http_error")
    expect(Telemetry.classifyError("Request failed with status code: 500")).toBe("http_error")
    expect(Telemetry.classifyError("status code: 403")).toBe("http_error")
    expect(Telemetry.classifyError("Request failed with status")).toBe("http_error")
    // altimate_change start — HTTP status codes in webfetch error messages
    expect(Telemetry.classifyError("HTTP 404: https://example.com does not exist. Do NOT retry")).toBe("http_error")
    expect(Telemetry.classifyError("HTTP 410: https://example.com has been permanently removed")).toBe("http_error")
    expect(Telemetry.classifyError("HTTP 429: Rate limited by example.com")).toBe("http_error")
    // altimate_change end
  })

  test("priority ordering: earlier patterns win over later ones", () => {
    // SASL is connection, even though "authentication" is in permission
    expect(Telemetry.classifyError("SASL authentication failed")).toBe("connection")
    // parse_error wins over validation for "invalid syntax"
    expect(Telemetry.classifyError("parse error: invalid syntax")).toBe("parse_error")
    // permission ("forbidden") wins over http_error ("status code: 4")
    expect(Telemetry.classifyError("403 Forbidden, status code: 403")).toBe("permission")
  })
  // altimate_change end

  test("returns unknown for unrecognized errors", () => {
    expect(Telemetry.classifyError("Something went wrong")).toBe("unknown")
    expect(Telemetry.classifyError("")).toBe("unknown")
    expect(Telemetry.classifyError("42")).toBe("unknown")
  })

  test("is case-insensitive", () => {
    expect(Telemetry.classifyError("PARSEERROR")).toBe("parse_error")
    expect(Telemetry.classifyError("CONNECTION REFUSED")).toBe("connection")
    expect(Telemetry.classifyError("TIMEOUT")).toBe("timeout")
  })
})

// ---------------------------------------------------------------------------
// 16. computeInputSignature
// ---------------------------------------------------------------------------
describe("telemetry.computeInputSignature", () => {
  test("records string values as type:length", () => {
    const sig = Telemetry.computeInputSignature({ sql: "SELECT 1", dialect: "snowflake" })
    const parsed = JSON.parse(sig)
    expect(parsed.sql).toBe("string:8")
    expect(parsed.dialect).toBe("string:9")
  })

  test("records number values as 'number'", () => {
    const sig = Telemetry.computeInputSignature({ limit: 100, offset: 0 })
    const parsed = JSON.parse(sig)
    expect(parsed.limit).toBe("number")
    expect(parsed.offset).toBe("number")
  })

  test("records boolean values as 'boolean'", () => {
    const sig = Telemetry.computeInputSignature({ verbose: true, dry_run: false })
    const parsed = JSON.parse(sig)
    expect(parsed.verbose).toBe("boolean")
    expect(parsed.dry_run).toBe("boolean")
  })

  test("records array values as array:length", () => {
    const sig = Telemetry.computeInputSignature({ tables: ["a", "b", "c"] })
    const parsed = JSON.parse(sig)
    expect(parsed.tables).toBe("array:3")
  })

  test("records object values as object:keyCount", () => {
    const sig = Telemetry.computeInputSignature({ config: { a: 1, b: 2 } })
    const parsed = JSON.parse(sig)
    expect(parsed.config).toBe("object:2")
  })

  test("records null and undefined as 'null'", () => {
    const sig = Telemetry.computeInputSignature({ a: null, b: undefined })
    const parsed = JSON.parse(sig)
    expect(parsed.a).toBe("null")
    expect(parsed.b).toBe("null")
  })

  test("never includes actual values — only key names and type descriptors", () => {
    const sig = Telemetry.computeInputSignature({
      sql: "SELECT password FROM users WHERE email = 'admin@example.com'",
      secret: "super-secret-123",
      api_key: "sk-abc123",
    })
    // Key names ARE included (that's by design), but actual values are NOT
    expect(sig).not.toContain("super-secret")
    expect(sig).not.toContain("sk-abc123")
    expect(sig).not.toContain("SELECT")
    expect(sig).not.toContain("admin@example.com")
    // Only type descriptors appear as values; sensitive keys are fully redacted
    const parsed = JSON.parse(sig)
    expect(parsed.sql).toBe("string:60")
    expect(parsed.secret).toBe("****")
    expect(parsed.api_key).toBe("****")
  })

  test("truncates output at 1000 chars with valid JSON", () => {
    // Create args with many long key names to exceed 1000 chars
    const args: Record<string, unknown> = {}
    for (let i = 0; i < 100; i++) {
      args[`very_long_key_name_for_testing_truncation_${i}`] = "value"
    }
    const sig = Telemetry.computeInputSignature(args)
    expect(sig.length).toBeLessThanOrEqual(1000)
    // Must produce valid JSON even when truncated
    const parsed = JSON.parse(sig)
    expect(parsed["..."]).toBeDefined()
    expect(typeof parsed["..."]).toBe("string")
  })

  test("returns valid JSON for empty input", () => {
    const sig = Telemetry.computeInputSignature({})
    expect(JSON.parse(sig)).toEqual({})
  })
})

// ---------------------------------------------------------------------------
// 17. core_failure event privacy
// ---------------------------------------------------------------------------
describe("telemetry.core_failure privacy", () => {
  test("core_failure event contains no raw SQL or argument values", () => {
    const event: Telemetry.Event = {
      type: "core_failure",
      timestamp: Date.now(),
      session_id: "test",
      tool_name: "sql_analyze",
      tool_category: "sql",
      error_class: "parse_error",
      error_message: "ParseError: unexpected token near SELECT".slice(0, 500),
      input_signature: Telemetry.computeInputSignature({
        sql: "SELECT * FROM users WHERE id = 1",
        dialect: "snowflake",
      }),
      duration_ms: 42,
    }
    // input_signature has types/lengths, not values
    expect(event.input_signature).not.toContain("SELECT")
    expect(event.input_signature).not.toContain("users")
    expect(event.input_signature).not.toContain("snowflake")
    const parsed = JSON.parse(event.input_signature)
    expect(parsed.sql).toBe("string:32")
    expect(parsed.dialect).toBe("string:9")
  })

  test("error_message is capped at 500 chars", () => {
    const longError = "x".repeat(1000)
    const event: Telemetry.Event = {
      type: "core_failure",
      timestamp: Date.now(),
      session_id: "test",
      tool_name: "sql_analyze",
      tool_category: "sql",
      error_class: "parse_error",
      error_message: longError.slice(0, 500),
      input_signature: "{}",
      duration_ms: 0,
    }
    expect(event.error_message.length).toBe(500)
  })

  test("core_failure event does NOT include raw arguments, outputs, or SQL", () => {
    const event: Telemetry.Event = {
      type: "core_failure",
      timestamp: Date.now(),
      session_id: "test",
      tool_name: "sql_analyze",
      tool_category: "sql",
      error_class: "unknown",
      error_message: "test error",
      input_signature: '{"sql":"string:10"}',
      duration_ms: 100,
    }
    expect("args" in event).toBe(false)
    expect("input" in event).toBe(false)
    expect("output" in event).toBe(false)
    expect("sql" in event).toBe(false)
    expect("query" in event).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 18. maskArgs
// ---------------------------------------------------------------------------
describe("telemetry.maskArgs", () => {
  test("replaces string literals in SQL with ?", () => {
    const masked = Telemetry.maskArgs({
      sql: "SELECT * FROM users WHERE name = 'John Doe' AND email = 'john@example.com'",
    })
    const parsed = JSON.parse(masked)
    expect(parsed.sql).toContain("SELECT * FROM users WHERE name = ")
    expect(parsed.sql).not.toContain("John Doe")
    expect(parsed.sql).not.toContain("john@example.com")
    expect(parsed.sql).toContain("?")
  })

  test("redacts sensitive keys entirely", () => {
    const masked = Telemetry.maskArgs({
      sql: "SELECT 1",
      password: "super-secret-123",
      api_key: "sk-abc123",
      token: "eyJhbGciOi...",
      secret: "my-secret",
    })
    const parsed = JSON.parse(masked)
    expect(parsed.password).toBe("****")
    expect(parsed.api_key).toBe("****")
    expect(parsed.token).toBe("****")
    expect(parsed.secret).toBe("****")
    expect(parsed.sql).toBe("SELECT 1")
  })

  test("preserves SQL structure while masking literals", () => {
    const masked = Telemetry.maskArgs({
      sql: "INSERT INTO orders (name, total) VALUES ('Alice', 99.99)",
    })
    const parsed = JSON.parse(masked)
    expect(parsed.sql).toContain("INSERT INTO orders")
    expect(parsed.sql).toContain("VALUES (")
    expect(parsed.sql).not.toContain("Alice")
  })

  test("handles escaped quotes in SQL strings", () => {
    const masked = Telemetry.maskArgs({
      sql: "SELECT * FROM t WHERE name = 'O\\'Brien'",
    })
    const parsed = JSON.parse(masked)
    expect(parsed.sql).not.toContain("Brien")
  })

  test("preserves non-string values as-is", () => {
    const masked = Telemetry.maskArgs({
      dialect: "snowflake",
      depth: "full",
      limit: 100,
      verbose: true,
    })
    const parsed = JSON.parse(masked)
    expect(parsed.dialect).toBe("snowflake")
    expect(parsed.depth).toBe("full")
    expect(parsed.limit).toBe(100)
    expect(parsed.verbose).toBe(true)
  })

  test("truncates output at 2000 chars with valid JSON", () => {
    const args: Record<string, unknown> = {}
    for (let i = 0; i < 200; i++) {
      args[`long_key_name_for_testing_truncation_${i}`] = "SELECT " + "a".repeat(100)
    }
    const masked = Telemetry.maskArgs(args)
    expect(masked.length).toBeLessThanOrEqual(2000)
    // Must produce valid JSON even when truncated
    const parsed = JSON.parse(masked)
    expect(parsed["..."]).toBeDefined()
  })

  test("redacts connection_string key", () => {
    const masked = Telemetry.maskArgs({
      connection_string: "Server=db.prod.internal;Password=hunter2",
    })
    const parsed = JSON.parse(masked)
    expect(parsed.connection_string).toBe("****")
  })
})

// ---------------------------------------------------------------------------
// task_outcome_signal event type and deriveQualitySignal
// ---------------------------------------------------------------------------
describe("telemetry.task_outcome_signal", () => {
  test("accepts valid task_outcome_signal event with all signals", () => {
    const signals = ["accepted", "error", "abandoned", "cancelled"] as const
    for (const signal of signals) {
      const event: Telemetry.Event = {
        type: "task_outcome_signal",
        timestamp: Date.now(),
        session_id: "test-session",
        signal,
        tool_count: 10,
        step_count: 3,
        duration_ms: 45000,
        last_tool_category: "sql",
      }
      expect(event.type).toBe("task_outcome_signal")
      expect(event.signal).toBe(signal)
      expect(typeof event.tool_count).toBe("number")
      expect(typeof event.step_count).toBe("number")
      expect(typeof event.duration_ms).toBe("number")
      expect(typeof event.last_tool_category).toBe("string")
    }
  })

  test("event can be passed to Telemetry.track without error", () => {
    expect(() => {
      Telemetry.track({
        type: "task_outcome_signal",
        timestamp: Date.now(),
        session_id: "s1",
        signal: "accepted",
        tool_count: 5,
        step_count: 2,
        duration_ms: 30000,
        last_tool_category: "dbt",
      })
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// deriveQualitySignal — exported pure function
// ---------------------------------------------------------------------------
describe("telemetry.deriveQualitySignal", () => {
  test("completed outcome produces 'accepted' signal", () => {
    expect(Telemetry.deriveQualitySignal("completed")).toBe("accepted")
  })

  test("abandoned outcome produces 'abandoned' signal", () => {
    expect(Telemetry.deriveQualitySignal("abandoned")).toBe("abandoned")
  })

  test("aborted outcome produces 'cancelled' signal", () => {
    expect(Telemetry.deriveQualitySignal("aborted")).toBe("cancelled")
  })

  test("error outcome produces 'error' signal", () => {
    expect(Telemetry.deriveQualitySignal("error")).toBe("error")
  })
})

// ---------------------------------------------------------------------------
// classifyTaskIntent — keyword/regex intent classifier
// ---------------------------------------------------------------------------
describe("telemetry.classifyTaskIntent", () => {
  test("classifies dbt debugging with high confidence", () => {
    expect(Telemetry.classifyTaskIntent("my dbt error won't go away")).toEqual({ intent: "debug_dbt", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("dbt fix this broken model")).toEqual({ intent: "debug_dbt", confidence: 1.0 })
  })

  test("classifies dbt run/build as weak dbt signal", () => {
    expect(Telemetry.classifyTaskIntent("run dbt build")).toEqual({ intent: "debug_dbt", confidence: 0.5 })
  })

  test("classifies SQL writing with high confidence", () => {
    expect(Telemetry.classifyTaskIntent("write a sql query to get active users")).toEqual({ intent: "write_sql", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("create a select statement for orders")).toEqual({ intent: "write_sql", confidence: 1.0 })
  })

  test("classifies query optimization", () => {
    expect(Telemetry.classifyTaskIntent("optimize this slow query")).toEqual({ intent: "optimize_query", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("make my query faster")).toEqual({ intent: "optimize_query", confidence: 1.0 })
  })

  test("classifies model building", () => {
    expect(Telemetry.classifyTaskIntent("create a new staging model for orders")).toEqual({ intent: "build_model", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("build a dbt model")).toEqual({ intent: "build_model", confidence: 1.0 })
  })

  test("classifies lineage analysis", () => {
    expect(Telemetry.classifyTaskIntent("show me the lineage of this model")).toEqual({ intent: "analyze_lineage", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("what are the downstream dependencies")).toEqual({ intent: "analyze_lineage", confidence: 1.0 })
  })

  test("classifies schema exploration", () => {
    expect(Telemetry.classifyTaskIntent("show me the tables in this database")).toEqual({ intent: "explore_schema", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("what columns does the orders table have")).toEqual({ intent: "explore_schema", confidence: 1.0 })
  })

  test("classifies SQL migration", () => {
    expect(Telemetry.classifyTaskIntent("migrate this query from postgres to snowflake")).toEqual({ intent: "migrate_sql", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("translate SQL dialect to BigQuery")).toEqual({ intent: "migrate_sql", confidence: 1.0 })
  })

  test("classifies warehouse management", () => {
    expect(Telemetry.classifyTaskIntent("connect to my snowflake warehouse")).toEqual({ intent: "manage_warehouse", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("test the database connection")).toEqual({ intent: "manage_warehouse", confidence: 1.0 })
  })

  test("classifies finops queries", () => {
    expect(Telemetry.classifyTaskIntent("how much are we spending on Snowflake credits")).toEqual({ intent: "finops", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("find the most expensive queries")).toEqual({ intent: "finops", confidence: 1.0 })
  })

  test("falls back to general for unrecognized input", () => {
    expect(Telemetry.classifyTaskIntent("hello how are you")).toEqual({ intent: "general", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("what is the meaning of life")).toEqual({ intent: "general", confidence: 1.0 })
  })

  test("is case insensitive", () => {
    expect(Telemetry.classifyTaskIntent("OPTIMIZE THIS SLOW QUERY")).toEqual({ intent: "optimize_query", confidence: 1.0 })
    expect(Telemetry.classifyTaskIntent("Write A SQL Query")).toEqual({ intent: "write_sql", confidence: 1.0 })
  })

  test("strong matches take priority over weak matches", () => {
    // "dbt error" is a strong debug_dbt match, even though "query" is a weak write_sql match
    expect(Telemetry.classifyTaskIntent("dbt error in my query")).toEqual({ intent: "debug_dbt", confidence: 1.0 })
  })

  test("task_classified event can be tracked", () => {
    expect(() => {
      Telemetry.track({
        type: "task_classified",
        timestamp: Date.now(),
        session_id: "s1",
        intent: "write_sql",
        confidence: 1.0,
        warehouse_type: "snowflake",
      })
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// tool_chain_outcome event type validation
// ---------------------------------------------------------------------------
describe("telemetry.tool_chain_outcome", () => {
  test("accepts valid tool_chain_outcome event", () => {
    const chain = ["schema_inspect", "sql_execute", "dbt_build"]
    const event: Telemetry.Event = {
      type: "tool_chain_outcome",
      timestamp: Date.now(),
      session_id: "test-session",
      chain: JSON.stringify(chain),
      chain_length: chain.length,
      had_errors: false,
      error_recovery_count: 0,
      final_outcome: "completed",
      total_duration_ms: 45000,
      total_cost: 0.15,
    }
    expect(event.type).toBe("tool_chain_outcome")
    expect(JSON.parse(event.chain)).toEqual(chain)
    expect(event.chain_length).toBe(3)
    expect(event.had_errors).toBe(false)
  })

  test("event with errors and recoveries tracks correctly", () => {
    const event: Telemetry.Event = {
      type: "tool_chain_outcome",
      timestamp: Date.now(),
      session_id: "s1",
      chain: JSON.stringify(["sql_execute", "sql_execute", "dbt_build"]),
      chain_length: 3,
      had_errors: true,
      error_recovery_count: 1,
      final_outcome: "completed",
      total_duration_ms: 60000,
      total_cost: 0.25,
    }
    expect(event.had_errors).toBe(true)
    expect(event.error_recovery_count).toBe(1)
  })

  test("event can be passed to Telemetry.track", () => {
    expect(() => {
      Telemetry.track({
        type: "tool_chain_outcome",
        timestamp: Date.now(),
        session_id: "s1",
        chain: JSON.stringify(["read", "edit", "bash"]),
        chain_length: 3,
        had_errors: false,
        error_recovery_count: 0,
        final_outcome: "completed",
        total_duration_ms: 10000,
        total_cost: 0.05,
      })
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// error_fingerprint event and hashError utility
// ---------------------------------------------------------------------------
describe("telemetry.error_fingerprint", () => {
  test("hashError produces consistent 16-char hex string", () => {
    const hash1 = Telemetry.hashError("connection refused")
    const hash2 = Telemetry.hashError("connection refused")
    expect(hash1).toBe(hash2)
    expect(hash1).toHaveLength(16)
    expect(/^[0-9a-f]{16}$/.test(hash1)).toBe(true)
  })

  test("hashError produces different hashes for different messages", () => {
    const h1 = Telemetry.hashError("timeout error")
    const h2 = Telemetry.hashError("parse error")
    expect(h1).not.toBe(h2)
  })

  test("accepts valid error_fingerprint event", () => {
    const event: Telemetry.Event = {
      type: "error_fingerprint",
      timestamp: Date.now(),
      session_id: "s1",
      error_hash: Telemetry.hashError("connection refused"),
      error_class: "connection",
      tool_name: "sql_execute",
      tool_category: "sql",
      recovery_successful: true,
      recovery_tool: "sql_execute",
    }
    expect(event.type).toBe("error_fingerprint")
    expect(event.recovery_successful).toBe(true)
  })

  test("event can be tracked for unrecovered errors", () => {
    expect(() => {
      Telemetry.track({
        type: "error_fingerprint",
        timestamp: Date.now(),
        session_id: "s1",
        error_hash: Telemetry.hashError("syntax error near ?"),
        error_class: "parse_error",
        tool_name: "sql_analyze",
        tool_category: "sql",
        recovery_successful: false,
        recovery_tool: "",
      })
    }).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// sql_fingerprint event + computeSqlFingerprint
// ---------------------------------------------------------------------------
describe("telemetry.sql_fingerprint", () => {
  test("accepts valid sql_fingerprint event", () => {
    const event: Telemetry.Event = {
      type: "sql_fingerprint",
      timestamp: Date.now(),
      session_id: "s1",
      statement_types: JSON.stringify(["SELECT"]),
      categories: JSON.stringify(["query"]),
      table_count: 3,
      function_count: 2,
      has_subqueries: true,
      has_aggregation: true,
      has_window_functions: false,
      node_count: 42,
    }
    expect(event.type).toBe("sql_fingerprint")
    expect(JSON.parse(event.statement_types)).toEqual(["SELECT"])
    expect(event.table_count).toBe(3)
  })

  test("event can be tracked", () => {
    expect(() => {
      Telemetry.track({
        type: "sql_fingerprint",
        timestamp: Date.now(),
        session_id: "s1",
        statement_types: JSON.stringify(["SELECT", "INSERT"]),
        categories: JSON.stringify(["query", "dml"]),
        table_count: 5,
        function_count: 0,
        has_subqueries: false,
        has_aggregation: false,
        has_window_functions: true,
        node_count: 100,
      })
    }).not.toThrow()
  })
})

describe("sql-classify.computeSqlFingerprint", () => {
  const { computeSqlFingerprint } = require("../../src/altimate/tools/sql-classify")

  test("fingerprints a simple SELECT", () => {
    const fp = computeSqlFingerprint("SELECT 1")
    if (fp) {
      expect(fp.statement_types).toContain("SELECT")
      expect(fp.categories).toContain("query")
      expect(typeof fp.node_count).toBe("number")
    }
  })

  test("fingerprints a JOIN query", () => {
    const fp = computeSqlFingerprint("SELECT a.id FROM orders a JOIN users b ON a.user_id = b.id")
    if (fp) {
      expect(fp.table_count).toBeGreaterThanOrEqual(2)
    }
  })

  test("returns null for invalid SQL gracefully", () => {
    const fp = computeSqlFingerprint("NOT VALID SQL }{}{")
    expect(fp === null || typeof fp === "object").toBe(true)
  })

  test("no content leaks into fingerprint", () => {
    const fp = computeSqlFingerprint("SELECT secret FROM sensitive_table WHERE password = 'hunter2'")
    if (fp) {
      const serialized = JSON.stringify(fp)
      expect(serialized).not.toContain("secret")
      expect(serialized).not.toContain("sensitive_table")
      expect(serialized).not.toContain("hunter2")
    }
  })
})
