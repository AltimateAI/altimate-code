// altimate_change - new file
//
// Bundles aws-credential-chain.ts with the release build's resolution settings (the "browser" condition, and
// awsNodeResolvePlugin unless the mode is "plain"), embedding a note that quotes the stub marker the way build.ts
// embeds CHANGELOG.md. Prints the bundle's path and the bundled modules that carry a stub. Run in its own process
// by test/provider/aws-node-resolve.test.ts: a second Bun.build inside `bun test` fails reading files.
import path from "path"
import { awsNodeResolvePlugin, nodeOnlyStubInputs } from "../../script/aws-node-resolve"

const [outdir, mode] = process.argv.slice(2)
const out = await Bun.build({
  entrypoints: [path.join(import.meta.dir, "aws-credential-chain.ts")],
  outdir,
  target: "bun",
  conditions: ["browser"],
  plugins: mode === "plain" ? [] : [awsNodeResolvePlugin],
  define: { EMBEDDED_NOTE: JSON.stringify('A changelog line quoting Symbol.for("node-only").') },
  metafile: true,
})
if (!out.success) {
  for (const log of out.logs) console.error(log)
  process.exit(1)
}
console.log(JSON.stringify({ file: out.outputs[0].path, stubInputs: nodeOnlyStubInputs(out.metafile) }))
