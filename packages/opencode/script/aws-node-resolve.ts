// altimate_change - new file
//
// The release build bundles with the "browser" export condition, which the Solid TUI needs. Under it, the AWS SDK's
// and Smithy's packages resolve to their browser entries, where every node-only export is a stub:
// `@smithy/core/config` exports `parseKnownFiles = Symbol.for("node-only")`. `fromNodeProviderChain` reads the AWS
// config and credentials files through it, so every Amazon Bedrock request in a compiled binary failed with
// "parseKnownFiles is not a function", while source runs, which resolve the node entries, worked.
//
// `awsNodeResolvePlugin` resolves those packages the way Node does and leaves the browser condition in place for
// everything else. `nodeOnlyStubInputs` is the build's check that no bundled module carries such a stub.
import fs from "fs"
import path from "path"
import type { BunPlugin } from "bun"

/** Packages that ship browser entries with node-only stubs. */
export const NODE_RESOLVED_PACKAGES = /^@(aws-sdk|smithy|aws-crypto)\//

export const awsNodeResolvePlugin: BunPlugin = {
  name: "aws-node-resolve",
  setup(build) {
    build.onResolve({ filter: NODE_RESOLVED_PACKAGES }, (args) => ({
      // The build script runs under Bun's own conditions (bun, node, import, require), never "browser".
      path: Bun.resolveSync(args.path, path.dirname(args.importer)),
    }))
  },
}

const NODE_ONLY_STUB = Buffer.from('Symbol.for("node-only")')

/** How many node-only stubs a file carries. Any is a node-only path that can't work. */
export function nodeOnlyStubCount(bytes: Uint8Array): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let count = 0
  for (let at = buf.indexOf(NODE_ONLY_STUB); at !== -1; at = buf.indexOf(NODE_ONLY_STUB, at + 1)) count++
  return count
}

/**
 * The bundled modules, from a Bun.build metafile, whose source carries a node-only stub. The check reads the
 * modules rather than the compiled binary: CHANGELOG.md, builtin skills and migrations are embedded verbatim and
 * may quote the marker.
 */
export function nodeOnlyStubInputs(metafile: { inputs: Record<string, unknown> } | undefined): string[] {
  if (!metafile) throw new Error("Bun.build returned no metafile, so the node-only stub check cannot run")
  return Object.keys(metafile.inputs).filter((input) => {
    const file = path.resolve(input)
    return fs.existsSync(file) && nodeOnlyStubCount(fs.readFileSync(file)) > 0
  })
}
