// altimate_change - new file
//
// Local fakes of the AWS endpoints an Amazon Bedrock turn touches, for running the compiled binary with each AWS
// credential source and no AWS account: Bedrock ConverseStream/Converse, STS AssumeRoleWithWebIdentity, the SSO
// portal's GetRoleCredentials, EC2 IMDSv2 and the ECS container credentials endpoint. Every credential endpoint
// issues its own fake key, and the fake Bedrock records how each request was signed and checks the signature with
// the secret that key was issued with. `startFakeProxy` is a plain forward proxy that marks what it forwarded.
import { createHash, createHmac } from "crypto"

/** A fake credential set. Built at run time so no literal in the source looks like an AWS key. */
export type FakeCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

export function fakeCredentials(tag: string, session = true): FakeCredentials {
  const id = tag.toUpperCase().replace(/[^A-Z0-9]/g, "")
  return {
    accessKeyId: ["AKID", id.padEnd(11, "X").slice(0, 11), "FAKE"].join(""),
    secretAccessKey: ["fake", "secret", tag].join("-"),
    sessionToken: session ? ["fake", "session", tag].join("-") : undefined,
  }
}

export type FakeCall = {
  kind: "bedrock" | "sts" | "sso" | "imds" | "ecs" | "unknown"
  method: string
  path: string
  /** Set when the request came through the fake proxy. */
  viaProxy: boolean
  /** Bedrock only: what the SigV4 Authorization header and x-amz-security-token carried. */
  sigv4?: {
    accessKeyId: string
    region: string
    service: string
    sessionToken?: string
    /** Whether the signature matches the secret issued with accessKeyId; undefined if no fake issued that key. */
    signatureValid?: boolean
  }
}

/** The values the credential endpoints check and hand out. */
export type FakeAwsIssuance = {
  sts: FakeCredentials
  sso: FakeCredentials
  imds: FakeCredentials
  ecs: FakeCredentials
  webIdentityToken: string
  roleArn: string
  ssoAccessToken: string
  ssoAccountId: string
  ssoRoleName: string
  /** Secrets of keys the test hands the binary directly (env, profile), so their signatures can be checked too. */
  extraKeys: FakeCredentials[]
}

const enc = new TextEncoder()
const PROXY_MARK = "x-fake-proxy"
const PROXY_BYPASS_VARS = ["NO_PROXY", "no_proxy"]
const FAR_FUTURE = "2099-01-01T00:00:00Z"

function eventHeader(name: string, value: string): Uint8Array {
  const n = enc.encode(name)
  const v = enc.encode(value)
  const out = new Uint8Array(4 + n.length + v.length)
  out[0] = n.length
  out.set(n, 1)
  out[1 + n.length] = 7 // string
  new DataView(out.buffer).setUint16(2 + n.length, v.length, false)
  out.set(v, 4 + n.length)
  return out
}

/** One `application/vnd.amazon.eventstream` frame carrying a JSON event. */
export function eventStreamFrame(eventType: string, payload: unknown): Uint8Array {
  const headers = [
    eventHeader(":event-type", eventType),
    eventHeader(":content-type", "application/json"),
    eventHeader(":message-type", "event"),
  ]
  const headersLength = headers.reduce((sum, h) => sum + h.length, 0)
  const body = enc.encode(JSON.stringify(payload))
  const total = 12 + headersLength + body.length + 4
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, total, false)
  view.setUint32(4, headersLength, false)
  view.setUint32(8, Bun.hash.crc32(out.subarray(0, 8)), false)
  let offset = 12
  for (const h of headers) {
    out.set(h, offset)
    offset += h.length
  }
  out.set(body, offset)
  view.setUint32(total - 4, Bun.hash.crc32(out.subarray(0, total - 4)), false)
  return out
}

/** The text every fake Bedrock reply carries, distinct enough to find in the binary's output. */
export const FAKE_BEDROCK_REPLY = ["fake", "bedrock", "reply"].join("-")
const REPLY = FAKE_BEDROCK_REPLY

function converseStreamReply() {
  const frames = [
    eventStreamFrame("messageStart", { role: "assistant", p: "a" }),
    eventStreamFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: REPLY }, p: "a" }),
    eventStreamFrame("contentBlockStop", { contentBlockIndex: 0, p: "a" }),
    eventStreamFrame("messageStop", { stopReason: "end_turn", p: "a" }),
    eventStreamFrame("metadata", {
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      metrics: { latencyMs: 1 },
      p: "a",
    }),
  ]
  return new Uint8Array(Buffer.concat(frames))
}

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest()
const rfc3986 = (s: string) => s.replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())

/**
 * Recomputes a SigV4 signature from the received request: the signed headers as received, the path encoded the
 * way non-S3 services encode it (the already-encoded path encoded once more), and the body's hash.
 */
function sigv4SignatureValid(req: Request, url: URL, body: Uint8Array, secret: string): boolean {
  const auth = req.headers.get("authorization") ?? ""
  const match = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]+)$/)
  if (!match) return false
  const [, , date, region, service, signedHeaders, signature] = match
  const amzDate = req.headers.get("x-amz-date") ?? ""
  // SigV4 requires host and x-amz-date to be signed; the SDK's signer also signs the session token header.
  const signed = signedHeaders.split(";")
  const required = ["host", "x-amz-date", ...(req.headers.has("x-amz-security-token") ? ["x-amz-security-token"] : [])]
  if (!required.every((h) => signed.includes(h)) || !amzDate.startsWith(date)) return false
  const canonicalHeaders = signedHeaders
    .split(";")
    .map((name) => `${name}:${(name === "host" ? url.host : (req.headers.get(name) ?? "")).trim().replace(/\s+/g, " ")}\n`)
    .join("")
  const canonicalPath = rfc3986(encodeURIComponent(url.pathname).replace(/%2F/g, "/"))
  const canonicalQuery = [...url.searchParams]
    .map(([k, v]) => [rfc3986(encodeURIComponent(k)), rfc3986(encodeURIComponent(v))])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&")
  const canonicalRequest = [req.method, canonicalPath, canonicalQuery, canonicalHeaders, signedHeaders, sha256Hex(body)].join(
    "\n",
  )
  const scope = `${date}/${region}/${service}/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n")
  const key = hmac(hmac(hmac(hmac("AWS4" + secret, date), region), service), "aws4_request")
  return createHmac("sha256", key).update(stringToSign).digest("hex") === signature
}

function stsReply(creds: FakeCredentials, roleArn: string): string {
  return `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleWithWebIdentityResult>
    <SubjectFromWebIdentityToken>fake-subject</SubjectFromWebIdentityToken>
    <AssumedRoleUser>
      <Arn>${roleArn}/fake-session</Arn>
      <AssumedRoleId>AROAFAKE:fake-session</AssumedRoleId>
    </AssumedRoleUser>
    <Credentials>
      <AccessKeyId>${creds.accessKeyId}</AccessKeyId>
      <SecretAccessKey>${creds.secretAccessKey}</SecretAccessKey>
      <SessionToken>${creds.sessionToken}</SessionToken>
      <Expiration>${FAR_FUTURE}</Expiration>
    </Credentials>
    <Provider>fake</Provider>
    <Audience>fake</Audience>
  </AssumeRoleWithWebIdentityResult>
  <ResponseMetadata><RequestId>fake-request</RequestId></ResponseMetadata>
</AssumeRoleWithWebIdentityResponse>`
}

const containerCredentialsJson = (creds: FakeCredentials) => ({
  Code: "Success",
  Type: "AWS-HMAC",
  AccessKeyId: creds.accessKeyId,
  SecretAccessKey: creds.secretAccessKey,
  Token: creds.sessionToken,
  Expiration: FAR_FUTURE,
  LastUpdated: new Date().toISOString(),
})

export const IMDS_ROLE = "fake-instance-role"
export const ECS_CREDENTIALS_PATH = "/v2/credentials/fake-task"

/** Starts every fake on one loopback port; the path tells them apart. */
export function startFakeAws(issuance: FakeAwsIssuance) {
  const calls: FakeCall[] = []
  const secrets = new Map<string, string>()
  for (const c of [issuance.sts, issuance.sso, issuance.imds, issuance.ecs, ...issuance.extraKeys])
    secrets.set(c.accessKeyId, c.secretAccessKey)
  const imdsToken = ["fake", "imds", "token"].join("-")

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const body = new Uint8Array(await req.arrayBuffer())
      const call: FakeCall = {
        kind: "unknown",
        method: req.method,
        path: url.pathname,
        viaProxy: req.headers.get(PROXY_MARK) === "1",
      }
      calls.push(call)

      if (req.method === "POST" && url.pathname.startsWith("/model/")) {
        call.kind = "bedrock"
        const m = (req.headers.get("authorization") ?? "").match(/Credential=([^/]+)\/\d{8}\/([^/]+)\/([^/]+)\//)
        if (!m) return Response.json({ message: "Missing Authentication Token" }, { status: 403 })
        const secret = secrets.get(m[1])
        call.sigv4 = {
          accessKeyId: m[1],
          region: m[2],
          service: m[3],
          sessionToken: req.headers.get("x-amz-security-token") ?? undefined,
          signatureValid: secret === undefined ? undefined : sigv4SignatureValid(req, url, body, secret),
        }
        if (url.pathname.endsWith("/converse-stream"))
          return new Response(converseStreamReply(), {
            headers: { "content-type": "application/vnd.amazon.eventstream" },
          })
        return Response.json({
          output: { message: { role: "assistant", content: [{ text: REPLY }] } },
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          metrics: { latencyMs: 1 },
        })
      }

      if (req.method === "POST" && url.pathname === "/") {
        call.kind = "sts"
        const form = new URLSearchParams(new TextDecoder().decode(body))
        if (
          form.get("Action") !== "AssumeRoleWithWebIdentity" ||
          form.get("WebIdentityToken") !== issuance.webIdentityToken ||
          form.get("RoleArn") !== issuance.roleArn
        )
          return new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", {
            status: 403,
            headers: { "content-type": "text/xml" },
          })
        return new Response(stsReply(issuance.sts, issuance.roleArn), { headers: { "content-type": "text/xml" } })
      }

      if (req.method === "GET" && url.pathname === "/federation/credentials") {
        call.kind = "sso"
        if (
          req.headers.get("x-amz-sso_bearer_token") !== issuance.ssoAccessToken ||
          url.searchParams.get("account_id") !== issuance.ssoAccountId ||
          url.searchParams.get("role_name") !== issuance.ssoRoleName
        )
          return Response.json({ message: "Session token not found or invalid" }, { status: 401 })
        return Response.json({
          roleCredentials: {
            accessKeyId: issuance.sso.accessKeyId,
            secretAccessKey: issuance.sso.secretAccessKey,
            sessionToken: issuance.sso.sessionToken,
            expiration: Date.parse(FAR_FUTURE),
          },
        })
      }

      if (url.pathname.startsWith("/latest/")) {
        call.kind = "imds"
        if (req.method === "PUT" && url.pathname === "/latest/api/token") return new Response(imdsToken)
        if (req.headers.get("x-aws-ec2-metadata-token") !== imdsToken) return new Response("", { status: 401 })
        if (url.pathname === "/latest/meta-data/iam/security-credentials/") return new Response(IMDS_ROLE)
        if (url.pathname === `/latest/meta-data/iam/security-credentials/${IMDS_ROLE}`)
          return Response.json(containerCredentialsJson(issuance.imds))
        return new Response("", { status: 404 })
      }

      if (req.method === "GET" && url.pathname === ECS_CREDENTIALS_PATH) {
        call.kind = "ecs"
        return Response.json(containerCredentialsJson(issuance.ecs))
      }

      return new Response("not faked", { status: 404 })
    },
  })

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    stop: () => server.stop(true),
  }
}

/**
 * A plain HTTP forward proxy: absolute-form requests are forwarded to their target with a mark header, and every
 * request it sees is logged and every forward counted. CONNECT (tunnelled HTTPS) is refused and logged; the fakes
 * are plain HTTP.
 */
export function startFakeProxy() {
  // The forwarding fetch below must reach the loopback fakes directly, not through a proxy the runner sets. The
  // test process's own values come back on stop().
  const saved = PROXY_BYPASS_VARS.map((k) => [k, process.env[k]] as const)
  for (const k of PROXY_BYPASS_VARS) process.env[k] = [process.env[k], "127.0.0.1"].filter(Boolean).join(",")
  const seen: { method: string; url: string }[] = []
  let forwarded = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      seen.push({ method: req.method, url: req.url })
      const target = new URL(req.url)
      if (req.method === "CONNECT" || target.hostname !== "127.0.0.1") return new Response("not forwarded", { status: 502 })
      const headers = new Headers(req.headers)
      headers.set(PROXY_MARK, "1")
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer()
      forwarded++
      const res = await fetch(target, { method: req.method, headers, body, redirect: "manual" })
      return new Response(res.body, { status: res.status, headers: res.headers })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    seen,
    /** How many requests the proxy forwarded to a fake. */
    forwarded: () => forwarded,
    stop: () => {
      server.stop(true)
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    },
  }
}
