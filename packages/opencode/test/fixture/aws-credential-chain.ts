// altimate_change - new file
//
// Bundled by test/provider/aws-node-resolve.test.ts with the release build's resolution settings: resolves the
// AWS credential chain for AWS_PROFILE, as the Amazon Bedrock provider does, and prints the access key id.
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"

// Defined by aws-credential-chain-build.ts; referenced so the bundle embeds it.
declare const EMBEDDED_NOTE: string
if (process.env.PRINT_EMBEDDED_NOTE) console.log(EMBEDDED_NOTE)

const credentials = await fromNodeProviderChain({ profile: process.env.AWS_PROFILE })()
console.log(JSON.stringify({ accessKeyId: credentials.accessKeyId }))
