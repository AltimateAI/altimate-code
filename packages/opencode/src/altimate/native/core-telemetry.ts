/**
 * altimate-core sends its own usage event (operation, duration, machine id) unless its opt-out
 * variables or `initSdk` say otherwise. Of the ways to turn telemetry off it reads only
 * `ALTIMATE_TELEMETRY_DISABLED`: not `DO_NOT_TRACK`, `OPENCODE_DISABLE_TELEMETRY`, the hosted profile
 * or assessment mode, nor `telemetry.disabled` in the config, and a variable set from this process does
 * not reach it. Those switch it off through `initSdk`, which only stores the setting. A core that cannot load has nothing to send.
 */
import { Flag, truthy } from "@opencode-ai/core/flag/flag"
import { Hosted } from "@opencode-ai/core/flag/hosted"

// Read as the CLI's own telemetry reads them: `true` or `1` in any case, and an `OPENCODE_` name under
// its documented `ALTIMATE_CLI_` spelling first.
const OPT_OUT_VARIABLES = ["ALTIMATE_TELEMETRY_DISABLED", "OPENCODE_DISABLE_TELEMETRY", "DO_NOT_TRACK"]

/** Whether this process runs with telemetry turned off by its environment. Read live. */
export function off(): boolean {
  return Flag.ALTIMATE_ASSESSMENT_MODE || Hosted.enabled() || OPT_OUT_VARIABLES.some(truthy)
}

export type CoreTelemetrySwitch = {
  initSdk?: (apiKey: string, tenant: string, backendUrl: string, reportFailures: boolean, telemetry: boolean) => void
}

/** Switches the usage event off on a core already loaded. */
export function silenceWith(core: CoreTelemetrySwitch): void {
  core.initSdk?.("", "", "", false, false)
}

export async function silence(): Promise<void> {
  try {
    silenceWith((await import("@altimateai/altimate-core")) as unknown as CoreTelemetrySwitch)
  } catch {
    // No core binary on this platform: no core call can run, so none can send.
  }
}

/** Startup's check: `off()`, or `telemetry.disabled` in the config files `directory` (else the working
 *  directory) sees. Telemetry's own init repeats it once the project's full config is loaded. */
export async function silenceIfOff(directory?: string): Promise<void> {
  if (off() || (await configTurnsOff(directory))) await silence()
}

async function configTurnsOff(directory?: string): Promise<boolean> {
  const { TelemetryConfig } = await import("../telemetry/config-state")
  return (await TelemetryConfig.disabledState(directory)) === "disabled"
}

export * as CoreTelemetry from "./core-telemetry"
