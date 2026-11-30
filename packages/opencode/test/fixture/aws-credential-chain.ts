// altimate_change - new file
//
// Bundled by test/provider/aws-node-resolve.test.ts with the release build's resolution settings: resolves the
// AWS credential chain for AWS_PROFILE, as the Amazon Bedrock provider does, and prints the access key id.
import { fromNodeProviderChain } from "@aws-sdk/credential-providers"

const credentials = await fromNodeProviderChain({ profile: process.env.AWS_PROFILE })()
console.log(JSON.stringify({ accessKeyId: credentials.accessKeyId }))
