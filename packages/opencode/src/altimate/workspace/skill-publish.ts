// altimate_change - new file
//
// Publishing a locally-authored skill to the linked workspace — the upload half
// of `skill-sync.ts`, which only ever pulls.
//
// Shaped so agents and commands can ride the same path later. A workspace skill
// is a NAMED BUNDLE OF FILES, and nothing below is skill-specific except the
// endpoint it posts to and the `SKILL.md` it reads a name out of. `collectBundle`
// and the binary guard take a directory, not a skill.
//
// Three rules this module exists to enforce, each of which is a bug if skipped:
//
//   1. Refuse non-UTF-8 files, naming the path. The wire format is
//      `{path, content}` with content as a STRING — the server does
//      `content.encode("utf-8")` on the way in and hands back a decoded string on
//      the way out. A bundle carrying a PNG therefore cannot round-trip: the
//      declared byte size stops matching after the re-encode and `skill-sync`
//      skips the whole skill, logging a warning nobody sees. Caught here it is
//      one clear local error; caught there it is a skill that silently vanishes
//      from every OTHER machine, days later, with nothing tying the symptom to
//      the cause.
//
//   2. Never publish from the managed snapshot. `.altimate-code/skill/_workspace`
//      holds skills the workspace sent us, and it sits under the same
//      `{skill,skills}/**​/SKILL.md` glob as the user's own — deliberately, since
//      that is how they load. A publish that walked "every skill in this project"
//      would upload the workspace's own skills back to it.
//
//   3. Remember the server's id after a first publish, so publishing again
//      UPDATES rather than creating a second bundle. Names are unique per creator
//      server-side, so a blind re-create answers 409 rather than duplicating —
//      but that turns an ordinary second publish into an error the user has to
//      interpret.
import fs from "fs/promises"
import path from "path"
import { existsSync, realpathSync } from "fs"
import { Log } from "@/altimate/util/log"
import { Global } from "@/global"
import { Filesystem } from "@/util/filesystem"
import { isInWorkspaceSnapshot } from "./snapshot-path"
import {
  ConflictError,
  ForbiddenError,
  NotConfiguredError,
  NotFoundError,
  WorkspaceApi,
  altimateRequest,
  reportUnrecoveredStatus,
} from "./api-client"
import type { ActAs, ConflictDetail } from "./api-client"
import { accountDigest, credentialDigest, resolveBinding } from "./state"
import { printable } from "../rules/printable"
import { RulesApiError } from "../rules/api"
import { ReviewApi } from "./review-api"
import { WorkspaceRole } from "./role"
import { ReviewNotices } from "./review-notices"

const log = Log.create({ service: "altimate-workspace-skill-publish" })

const SKILLS_BASE = "/skills"
/** Must stay in step with `skill-sync.ts`. Duplicated rather than exported from
 * there because importing it would pull the whole sync module — and its
 * process-global store — into every caller that only wants to publish. */
const MANAGED_DIR = path.join(".altimate-code", "skill", "_workspace")

/** Written by the VS Code / Cursor extension into every skill directory it delivers from the
 * workspace (`.claude/skills/altimate-*`, `.agents/skills/altimate-*`). Those roots are also this
 * project's own skill-discovery roots, so without the marker a delivered skill would be offered for
 * publish — and uploaded back to the workspace that sent it, as a new skill owned by the publisher.
 * The name is the extension's (`OWNERSHIP_MARKER` in its `customSkillDelivery.ts`); keep in step. */
export const IDE_DELIVERED_MARKER = ".altimate-managed.json"

/** Mirrors the server's own ceilings so an oversized bundle fails locally, with a
 * usable message, instead of after a long upload. `MAX_BUNDLE_FILES` and
 * `MAX_BUNDLE_BYTES` in `app/service/custom_skills/bundle.py`; a mismatch
 * here means a bundle that passes locally, uploads in full, and is refused
 * with a 400 — which is the case these exist to prevent. */
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024
const MAX_BUNDLE_FILES = 100

/** Never published, whatever is in the directory.
 *
 * A skill directory is a folder the user works in, so it accumulates things
 * that are not the skill: an editor's swap file, macOS's `.DS_Store`, a `.git`
 * from a skill installed by clone — and `.env` / `.envrc`, which are the ones
 * that matter. Publishing is a share: a public skill's bundle is readable
 * tenant-wide, and a secret that reaches it cannot be recalled by deleting the
 * local file. Skipped silently, where a named refusal would be noise about
 * files the user did not mean to publish either.
 *
 * A blocklist, so incomplete by construction: it catches the common shapes,
 * not every file that could hold a secret. A `config.yaml` with a token in it
 * ships. The credential shapes below are the ones that arrive by copy or by
 * habit — a private key dropped next to a script, an `.npmrc` with a token —
 * and are never part of a skill. */
const NEVER_PUBLISH_DIRS = new Set([".git", "node_modules", "__pycache__", ".ssh", ".aws", ".gnupg", ".altimate"])
const NEVER_PUBLISH_NAMES = new Set([
  ".git",
  ".ds_store",
  "thumbs.db",
  ".env",
  ".envrc",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
])
const NEVER_PUBLISH_SUFFIXES = [
  "~",
  ".swp",
  ".swo",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".ppk",
  ".kdbx",
  ".secret",
]
function isJunkFile(name: string): boolean {
  // Case-folded: Windows and macOS file systems are case-insensitive by
  // default, so `.ENV` is the same file as `.env` there and must not slip
  // past a case-sensitive match.
  const lower = name.toLowerCase()
  return (
    // A worktree's `.git` is a regular FILE pointing at the main repository,
    // not a directory — so the directory skip alone did not cover it.
    NEVER_PUBLISH_NAMES.has(lower) ||
    lower.startsWith(".env.") ||
    lower.startsWith("secrets.") ||
    NEVER_PUBLISH_SUFFIXES.some((suffix) => lower.endsWith(suffix))
  )
}
/** The shared request budget is 15s and covers the upload itself; a legal 10MB
 * bundle needs ~5.5 Mbps sustained just to fit inside it. Uploads get their
 * own. */
const UPLOAD_TIMEOUT_MS = 120_000
const READ_CHUNK_BYTES = 256 * 1024

export interface BundleFile {
  path: string
  content: string
}

export class BinaryFileError extends Error {
  constructor(readonly filePath: string) {
    super(
      `"${filePath}" is not UTF-8 text. Workspace skill bundles are transported as text, ` +
        `so binary files cannot be published — remove it, or keep it outside the skill.`,
    )
    this.name = "BinaryFileError"
  }
}

export class ManagedSkillError extends Error {
  constructor(readonly filePath: string) {
    super(
      `"${filePath}" is a skill this workspace sent to you, not one you authored. ` +
        `Publishing it would send the workspace's own skill back to it.`,
    )
    this.name = "ManagedSkillError"
  }
}

export class BundleTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BundleTooLargeError"
  }
}

/** Nothing to publish. Its own type: a caller switching on errors must not file
 * "empty" under the size ceiling. */
export class EmptyBundleError extends Error {
  constructor() {
    super("This skill directory has no files to publish.")
    this.name = "EmptyBundleError"
  }
}

/** A bundle must be self-contained. Local discovery follows links, so a skill
 * that reaches its files through one works here — and a publish that silently
 * skipped the link would arrive everywhere else with those files missing, the
 * same silent-vanish rule 1 exists to prevent. Following the link instead would
 * publish whatever it points at, which may be outside the project entirely. */
export class SymlinkError extends Error {
  constructor(readonly filePath: string) {
    super(
      `"${filePath}" is a symbolic link. Workspace skill bundles must be self-contained — ` +
        `copy the target into the skill, or keep it outside.`,
    )
    this.name = "SymlinkError"
  }
}

/** The workspace already has a skill of this name owned by this user, and this
 * machine has no id for it — so it was published from somewhere else.
 *
 * A distinct type rather than re-raising the API's `ConflictError`: that one
 * carries a structured server detail, and constructing a fake one to hold a
 * client-authored sentence would misrepresent the envelope. */
/** The project is not linked to a workspace, so there is nowhere to publish to.
 * Raised BEFORE anything is uploaded: publishing first and failing to attach
 * would leave a skill on the server attached to nothing — invisible in every
 * workspace UI, which is exactly the report that motivated this module. */
export class NotLinkedError extends Error {
  constructor() {
    super("This project is not linked to a workspace. Run `altimate-code link` first.")
    this.name = "NotLinkedError"
  }
}

/** The Altimate sign-in changed while the publish started: nothing was uploaded. */
export class CredentialsChangedError extends Error {
  constructor() {
    super("Your Altimate sign-in changed while publishing; nothing was uploaded. Publish again.")
    this.name = "CredentialsChangedError"
  }
}

/** The skill directory is not a project skill: it lives outside the project
 * (a personal skill under `~/.claude/skills` or the like), or it reaches
 * the project only through a symbolic link. Publishing shares a bundle with
 * the whole workspace — a personal skill is not the user's to share by
 * accident, and a linked root would publish whatever it points at, which
 * `isManagedSkill` cannot see if the target is not the managed snapshot. */
export class NotProjectSkillError extends Error {
  constructor(readonly skillDirectory: string) {
    super(
      `"${skillDirectory}" is not a skill of this project — it lives outside the project, or is reached ` +
        `through a symbolic link. Only a project's own skills can be published to its workspace.`,
    )
    this.name = "NotProjectSkillError"
  }
}

/** The project is linked to a workspace the caller does not own. Linking
 * needs only visibility — a colleague's shared workspace can be linked to —
 * but attaching a skill is a write against the workspace and needs
 * ownership. Raised BEFORE anything is uploaded, for the same reason as
 * `NotLinkedError`: a skill created and then refused attachment is the
 * orphan this module exists to prevent, and nothing from the CLI would ever
 * attach it. */
export class NotWorkspaceOwnerError extends Error {
  constructor(readonly workspaceName: string) {
    super(
      `This project is linked to "${workspaceName}", which belongs to someone else. ` +
        `Skills can only be published to a workspace you own — link this project to one of yours, ` +
        `or ask the owner to publish it.`,
    )
    this.name = "NotWorkspaceOwnerError"
  }
}

/** The skill exists on the server but could not be attached to the workspace.
 * Carries the id so the caller can say so precisely: the next publish takes the
 * update path and retries the attachment, so nothing is stranded. */
export class AttachFailedError extends Error {
  constructor(
    readonly publicId: string,
    cause: unknown,
  ) {
    super(`The skill was uploaded (id ${publicId}) but could not be attached to the workspace: ${printable(String(cause))}`)
    this.name = "AttachFailedError"
  }
}

/** The workspace reviews what members add, and review is off: only its owner adds skills. Raised before anything is
 * uploaded (from the workspace's review summary), or when the owner turned review off while this publish ran (the
 * server's 409 `review_disabled`). */
export class ReviewDisabledError extends Error {
  constructor(
    readonly workspaceName: string,
    ownerName?: string | null,
  ) {
    const owner = ownerName ? printable(ownerName) : "its owner"
    super(
      `"${printable(workspaceName)}" belongs to ${owner}, and review is off there, so only ${owner} or an admin of it can ` +
        `add skills to it. Ask one of them to turn on review in the workspace, or to publish the skill.`,
    )
    this.name = "ReviewDisabledError"
  }
}

/** The author already has as many open review requests on this workspace as the server allows (409
 * `too_many_requests`). The skill was uploaded; publishing again once some are decided sends it. */
export class TooManyReviewRequestsError extends Error {
  constructor(readonly publicId: string) {
    super(
      `The skill was uploaded (id ${publicId}), but you already have as many open review requests on this workspace as it ` +
        `allows. Publish again once the owner or an admin has decided some of them; \`altimate-code workspace review status\` lists them.`,
    )
    this.name = "TooManyReviewRequestsError"
  }
}

// altimate_change start — workspace review: request changes
/** The skill was sent back for changes, and this publish sent the same content again (409 `unchanged`). The skill was
 * uploaded; publishing again only helps once it is changed. */
export class UnchangedSinceSentBackError extends Error {
  constructor(readonly publicId: string) {
    super(
      `The skill was uploaded (id ${publicId}), but it is the version that was sent back for changes, so it was not sent ` +
        `again. Change it as the reviewer asked, then publish it again; \`altimate-code workspace review status\` shows the comment.`,
    )
    this.name = "UnchangedSinceSentBackError"
  }
}
// altimate_change end

/** The skill exists on the server but could not be sent for review. The next publish takes the update path and submits
 * again (a submission of unchanged content is answered as a duplicate), so nothing is stranded. */
export class SubmitFailedError extends Error {
  constructor(
    readonly publicId: string,
    cause: unknown,
  ) {
    super(
      `The skill was uploaded (id ${publicId}) but could not be sent to the workspace: ` +
        `${printable(cause instanceof Error ? cause.message : String(cause))}. Publish again to retry.`,
    )
    this.name = "SubmitFailedError"
  }
}

/** The skill changed in the workspace between this publish reading it and
 * writing it — someone edited it in the web UI mid-upload. The server's
 * compare-and-swap refused, nothing was written, and publishing again picks up
 * their version. A distinct type because the advice is "try again", where a
 * name conflict's is "rename". */
export class SkillChangedElsewhereError extends Error {
  constructor(readonly skillName: string) {
    super(
      `"${skillName}" was edited in the workspace while this publish was uploading, ` +
        `so nothing was changed. Publish again to apply your version on top of theirs.`,
    )
    this.name = "SkillChangedElsewhereError"
  }
}

/** Names are unique per creator across the whole ACCOUNT, not per workspace: the
 * conflicting skill may live in a workspace this project was never linked to, so
 * the message names the account scope — and the owning workspace when the 409
 * detail carries it — rather than sending the user to look in the wrong place. */
export class SkillNameConflictError extends Error {
  constructor(
    readonly skillName: string,
    operation: "create" | "rename" = "create",
    owner?: Pick<ConflictDetail, "existing_datamate_id" | "existing_datamate_name">,
  ) {
    const where = ownerWorkspace(owner)
    const scope = where ? `in your account (in workspace ${where})` : "in your account"
    super(
      operation === "rename"
        ? `You already have another skill named "${skillName}" ${scope}. Choose a different name for this skill, or rename the other skill first.`
        : `A skill named "${skillName}" already exists ${scope}, published from another project ` +
          `or machine, so this publish cannot update it — rename this skill, update the original ` +
          `from where it was published, or publish again with \`--replace\` to update it from here.`,
    )
    this.name = "SkillNameConflictError"
  }
}

function ownerWorkspace(owner?: Pick<ConflictDetail, "existing_datamate_id" | "existing_datamate_name">) {
  const name = typeof owner?.existing_datamate_name === "string" ? owner.existing_datamate_name.trim() : ""
  const id = typeof owner?.existing_datamate_id === "number" ? owner.existing_datamate_id : undefined
  if (name && id !== undefined) return `"${name}" (id ${id})`
  if (name) return `"${name}"`
  if (id !== undefined) return `id ${id}`
  return ""
}

export interface PublishReport {
  action: "created" | "updated"
  publicId: string
  name: string
  files: number
  bytes: number
  /** The workspace the skill was published to. */
  datamateId: number
  workspaceName: string
  /** The server's answer to the submission, when the workspace has review (`POST /datamates/{id}/reviews`). Absent
   * from a server without it: the skill was attached as before. */
  review?: PublishReview
}

export interface PublishReview {
  /** `active`: the workspace serves it now (the owner's own, attached directly, or already approved); `pending`: it waits
   * for the owner's review. */
  status: "active" | "pending"
  attachedDirectly: boolean
  /** The same content was already open or already active: nothing new was submitted. */
  duplicate: boolean
  ownerName: string | null
  contribution: ReviewApi.Contribution | null
}

/** Read one directory into a bundle, refusing anything that cannot survive the
 * transport.
 *
 * Strict decoding is the whole point: `TextDecoder` with `fatal: true` throws on
 * an invalid sequence, where the default silently substitutes U+FFFD and would
 * hand us a "valid" string that reassembles into a different file. */
export async function collectBundle(dir: string): Promise<BundleFile[]> {
  const root = path.resolve(dir)
  const files: BundleFile[] = []
  let bytes = 0

  const tooLarge = () => new BundleTooLargeError(`This skill is larger than ${MAX_BUNDLE_BYTES / (1024 * 1024)}MB.`)

  const walk = async (current: string): Promise<void> => {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const relative = path.relative(root, full).split(path.sep).join("/")
      if (entry.isDirectory()) {
        if (NEVER_PUBLISH_DIRS.has(entry.name.toLowerCase())) continue
        await walk(full)
        continue
      }
      if (isJunkFile(entry.name)) continue
      // Named, not skipped. `readdir` reports a link as neither file nor
      // directory, and a bare `continue` here dropped it from the bundle with
      // nothing said.
      if (entry.isSymbolicLink()) throw new SymlinkError(relative)
      if (!entry.isFile()) continue
      // Bounded read. `readFile` pulls the whole file into memory before any
      // size check can run, so a single oversized file got through the very
      // guard meant to stop it — and a stat beforehand only narrows the
      // window, since the file can grow between the stat and the read. The
      // stat is kept as the cheap refusal; the read itself goes through a
      // handle in chunks and stops the moment the budget is exceeded, so
      // what is held in memory never passes the limit by more than a chunk.
      // Before the read, like the byte ceiling: file 201 was read and decoded
      // in full before being rejected.
      if (files.length >= MAX_BUNDLE_FILES)
        throw new BundleTooLargeError(`This skill has more than ${MAX_BUNDLE_FILES} files.`)
      const allowed = MAX_BUNDLE_BYTES - bytes
      const handle = await fs.open(full, "r")
      let raw: Buffer
      try {
        const stat = await handle.stat()
        if (stat.size > allowed) throw tooLarge()
        const chunks: Buffer[] = []
        let total = 0
        for (;;) {
          const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES)
          const { bytesRead } = await handle.read(chunk, 0, chunk.length, total)
          if (bytesRead === 0) break
          total += bytesRead
          if (total > allowed) throw tooLarge()
          chunks.push(chunk.subarray(0, bytesRead))
        }
        raw = Buffer.concat(chunks, total)
      } finally {
        await handle.close()
      }
      let content: string
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(raw)
      } catch {
        throw new BinaryFileError(relative)
      }
      bytes += raw.byteLength
      files.push({ path: relative, content })
    }
  }

  await walk(root)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

/** True when this skill came from the workspace: it lives inside the workspace-owned snapshot, or
 * the IDE extension delivered it (see {@link IDE_DELIVERED_MARKER}). */
export function isManagedSkill(projectDirectory: string, skillDirectory: string): boolean {
  // `path.resolve` is lexical: it normalises `..` and makes the path absolute,
  // but it does not follow links. A skill directory that IS a symlink into the
  // workspace-owned snapshot therefore resolved to its own link path, missed
  // this check, and `collectBundle` then walked through the link and published
  // the workspace's own skills back to it. Compare real paths where they exist.
  const real = (p: string): string => {
    try {
      return realpathSync(p)
    } catch {
      // Absent or unreadable: fall back to the lexical form. A path that does
      // not exist cannot be a link into the snapshot, and `collectBundle` will
      // fail on it in a moment anyway.
      return path.resolve(p)
    }
  }
  const managed = real(path.resolve(projectDirectory, MANAGED_DIR))
  const candidate = real(skillDirectory)
  if (candidate === managed || candidate.startsWith(managed + path.sep)) return true
  // A snapshot above the project directory: discovery reads config directories up to the worktree.
  if (isInWorkspaceSnapshot(candidate)) return true
  // A delivered skill sits in the project's own discovery roots, not under the snapshot.
  return existsSync(path.join(candidate, IDE_DELIVERED_MARKER))
}

// ---------------------------------------------------------------------------
// Published-id bookkeeping
//
// A local file rather than `SKILL.md` frontmatter, deliberately. Frontmatter is
// committed, so the id would travel with the skill: a colleague cloning the repo
// and publishing would UPDATE the original author's bundle rather than create
// their own. It would also put a server identifier into a file the user edits by
// hand, and show up in every diff. The id is a fact about "this machine published
// this skill to this workspace", which is exactly the scope of local state.
// ---------------------------------------------------------------------------

interface PublishedRecord {
  publicId: string
  tenant: string
  apiUrl: string
  /** The server's `created_by` for the skill. Present on rows written by
   * this version; absent on legacy rows, which are re-homed on first read. */
  createdBy?: number
}

function ledgerPath(): string {
  return path.join(Global.Path.state, "altimate-published-skills.json")
}

/** Test seam: where the ledger lives, so a test can seed a legacy row without
 * guessing the state directory. */
export const ledgerPathForTests = ledgerPath

/** Shape check, not a cast. The file comes off disk and could be anything — an
 * older layout, hand-edited, half-written. A malformed row must be dropped rather
 * than trusted into a PATCH against a garbage id. */
function isPublishedRecord(value: unknown): value is PublishedRecord {
  if (!value || typeof value !== "object") return false
  const r = value as Record<string, unknown>
  if (typeof r.publicId !== "string" || typeof r.tenant !== "string" || typeof r.apiUrl !== "string") return false
  return r.createdBy === undefined || typeof r.createdBy === "number"
}

async function readLedger(): Promise<Record<string, PublishedRecord>> {
  try {
    const raw = await Filesystem.readText(ledgerPath())
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    // Per-entry, so one corrupt row costs its own skill a re-create rather than
    // discarding every other skill's id.
    const out: Record<string, PublishedRecord> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>))
      if (isPublishedRecord(value)) out[key] = value
    return out
  } catch {
    // Absent or unreadable both mean "nothing known", which costs a create that
    // may 409 — recoverable — rather than an update against a guessed id.
    return {}
  }
}

/** The account a publish runs under, as the ledger scopes it. The USER is in
 * it because the server scopes skill names per creator: two users of one
 * tenant who publish the same directory are two creators, and a ledger keyed
 * on tenant alone handed the second user the first user's id — a PATCH the
 * server refuses with 403.
 *
 * The user id, not a digest of the API key, which is what an earlier version
 * used. A key is rotated; the user is not. Under the digest a rotation made
 * every published id on this machine unreachable — the next publish created
 * again, the server answered 409 on the name, and the user was told the
 * skill "was published from somewhere else". */
interface LedgerScope {
  tenant: string
  apiUrl: string
  userId: number
}

async function currentScope(actAs: ActAs): Promise<LedgerScope> {
  const userId = await WorkspaceApi.whoami(actAs)
  return { tenant: actAs.instance, apiUrl: actAs.url, userId }
}

/** The skill directory as the ledger identifies it: its real path. `path.resolve`
 * is lexical, so one directory reached through a link — `/tmp` and
 * `/private/tmp`, a linked worktree — was two ledger keys, and the second
 * publish created again and 409'd on its own name. Same fallback
 * `isManagedSkill` uses: a path that does not exist cannot be a link. */
function skillIdentity(skillDir: string): string {
  try {
    return realpathSync(skillDir)
  } catch {
    return path.resolve(skillDir)
  }
}

/** Keyed on the skill directory AND the account it was published under, so a
 * rename of the skill's *name* does not orphan its id, two skills in different
 * projects cannot collide, and — the reason the account is in the key —
 * publishing one directory to two accounts keeps an id for each.
 *
 * A bare directory key held one record, so switching accounts overwrote the
 * previous account's id: switching back created a second skill and then 409'd on
 * the name that was already there, with no way to reach the original. */
function ledgerKey(skillDir: string, scope: LedgerScope): string {
  return `${scope.tenant}|${scope.apiUrl}|u${scope.userId}|${skillIdentity(skillDir)}`
}

/** Serialises ledger access, the same way `memory-index` serialises its own.
 * Two publishes running at once each read, mutate and write the whole file, so
 * the later write dropped the earlier one's id — and that skill's next publish
 * created again and 409'd on its own name. Reads go through it too: a read that
 * overlapped a queued write saw a ledger without the id it was about to hold.
 *
 * In-process only. Two `altimate` processes publishing at once still race the
 * file; the atomic write below keeps that from corrupting it, and the cost of
 * losing is one id — a 409 on that skill's next publish, not data. */
let ledgerChain: Promise<unknown> = Promise.resolve()

function withLedger<T>(task: () => Promise<T>): Promise<T> {
  const run = ledgerChain.then(task)
  ledgerChain = run.catch(() => {})
  return run
}

async function recordPublished(skillDir: string, scope: LedgerScope, record: PublishedRecord): Promise<void> {
  return withLedger(async () => {
    try {
      // Re-read INSIDE the chain: a copy read before the previous write landed
      // would carry that write away again when this one persists.
      const ledger = await readLedger()
      ledger[ledgerKey(skillDir, scope)] = record
      // Atomic (write-then-rename), so a process killed mid-write leaves the
      // previous ledger rather than a truncated one — which `readLedger`
      // would read as empty, dropping EVERY skill's id at once.
      Filesystem.writeJsonAtomic(ledgerPath(), ledger)
    } catch (err) {
      // Best-effort. Losing the id costs a 409 on the next publish, not data.
      log.warn("could not record the published skill id", { err: String(err) })
    }
  })
}

async function knownPublicId(skillDir: string, scope: LedgerScope, actAs: ActAs): Promise<string | null> {
  const record = await withLedger(async () => {
    const ledger = await readLedger()
    // Current key first. Then ANY row for this directory under this account,
    // whatever key shape an earlier version wrote it with. The digest shape
    // in particular cannot be looked up by recomputing it: after a rotation
    // the digest on disk is of a key nobody has any more — which is the
    // whole case. So the fallback scans by directory and lets the server
    // decide whose skill it is, below.
    const exact = ledger[ledgerKey(skillDir, scope)]
    if (exact) return exact
    const real = skillIdentity(skillDir)
    const lexical = path.resolve(skillDir)
    const prefix = `${scope.tenant}|${scope.apiUrl}|`
    for (const [key, row] of Object.entries(ledger)) {
      const dir = key.startsWith(prefix) ? key.slice(key.lastIndexOf("|") + 1) : key
      if (dir === real || dir === lexical) return row
    }
    return null
  })
  if (!record) return null
  // Still checked, not implied by the key: a legacy row can belong to
  // another account.
  if (record.tenant !== scope.tenant || record.apiUrl !== scope.apiUrl) return null
  // A legacy row carries no creator. It is trusted only once the server says
  // the skill is this user's — one GET, and the row is re-homed under the
  // current key so the question is not asked again. Someone else's, or
  // gone: not ours, and the create path takes over.
  if (record.createdBy === undefined) {
    const owner = await skillOwner(record.publicId, actAs)
    if (owner !== scope.userId) return null
    await recordPublished(skillDir, scope, { ...record, createdBy: owner })
  } else if (record.createdBy !== scope.userId) return null
  return record.publicId
}

/** `created_by` from the skill's detail, or null when the skill is gone. */
async function skillOwner(publicId: string, actAs: ActAs): Promise<number | null> {
  try {
    const detail = await altimateRequest<{ created_by?: unknown; skill?: { created_by?: unknown } }>(
      "GET",
      `/${encodeURIComponent(publicId)}`,
      // altimate_change - a 404 is the answer "the skill is gone", not a failed call
      { base: SKILLS_BASE, expectedStatuses: [404], actAs },
    )
    const raw = detail?.skill?.created_by ?? detail?.created_by
    return typeof raw === "number" ? raw : null
  } catch (err) {
    if (err instanceof NotFoundError) return null
    throw err
  }
}

/** One publish per skill directory at a time. The ledger chain serialises the
 * bookkeeping, but two publishes of the SAME directory overlapping their
 * lookup-and-create both found no id, both POSTed, and the loser was told the
 * skill "was published from somewhere else" — by this machine, seconds ago. */
const publishChains = new Map<string, Promise<unknown>>()

function withPublishLock<T>(skillDir: string, task: () => Promise<T>): Promise<T> {
  const key = skillIdentity(skillDir)
  const run = (publishChains.get(key) ?? Promise.resolve()).then(task)
  const settled = run.catch(() => {}).then(() => {
    if (publishChains.get(key) === settled) publishChains.delete(key)
  })
  publishChains.set(key, settled)
  return run
}

/** Attach a published skill to the workspace this project is bound to.
 *
 * Creating a skill and attaching it are two calls on the server, and only the
 * first was ever made. A skill that is created but attached to nothing does not
 * appear in any workspace — the CLI lists workspace skills with
 * ``GET /skills?datamate_id=``, and so does the web UI — so from the user's
 * side "publish" had done nothing visible.
 *
 * ``PUT /skills/{id}/datamates`` REPLACES the whole set. A bare put with one id
 * would silently detach the skill from every other workspace it was already on,
 * so the current set is read first and merged. */
async function attachToWorkspace(publicId: string, datamateId: number, actAs: ActAs): Promise<void> {
  // The server answers `{skill: {...}}` (`CustomSkillResponse`); a flat body
  // is tolerated the way `extractPublicId` tolerates both. Reading only the
  // top level found nothing, and the replace below then detached the skill
  // from every workspace it was already on.
  const current = await attachedWorkspaces(publicId, actAs)
  if (current.includes(datamateId)) return
  await altimateRequest<unknown>("PUT", `/${encodeURIComponent(publicId)}/datamates`, {
    base: SKILLS_BASE,
    actAs,
    body: { datamate_ids: [...current, datamateId] },
    allowEmptyBody: true,
  })
}

/** Publish a skill directory to the workspace, creating it or updating the bundle
 * already published from this machine.
 *
 * `privacy` is left unset: the server defaults to `private`. Publishing should
 * attach a skill to a workspace, not disclose it to the whole organisation as a
 * side effect of a command whose name says nothing about visibility. */
export interface PublishInput {
  /** Where the workspace binding lives — the directory the session was
   * started in. `resolveBinding` is keyed on it. */
  projectDirectory: string
  /** The boundary a skill must lie within to count as this project's.
   * Discovery walks up to the git worktree root, so a skill under
   * `repo/.opencode/skills` is the project's even when the session started
   * in `repo/models` — and `projectDirectory` alone would refuse it.
   * Defaults to `projectDirectory` for a project with no worktree. */
  projectRoot?: string
  skillDirectory: string
  name: string
  description: string
  // altimate_change start — learn: adopt a same-name skill this user published from another checkout
  /** Adopt this user's existing same-name skill in the workspace and update it, instead of refusing
   * with `SkillNameConflictError`. Opt-in: without it a second machine never silently overwrites a
   * version published elsewhere. */
  replace?: boolean
  // altimate_change end
}

export async function publishSkill(input: PublishInput): Promise<PublishReport> {
  return withPublishLock(input.skillDirectory, () => publishSkillUnlocked(input))
}

async function publishSkillUnlocked(input: PublishInput): Promise<PublishReport> {
  if (isManagedSkill(input.projectDirectory, input.skillDirectory))
    throw new ManagedSkillError(input.skillDirectory)
  // The root itself, resolved: `collectBundle` refuses links INSIDE the
  // skill, but a root that is a link is followed, and would publish whatever
  // it points at. And the resolved root must be inside the project: the
  // loader also serves personal skills from under the home directory, which
  // are not this workspace's to receive. The REAL path that passed is what
  // the walk reads, so a root swapped after the check is not what uploads.
  const skillRoot = assertProjectSkill(input.projectRoot ?? input.projectDirectory, input.skillDirectory)

  // Before the bundle is even read. An unlinked project has nowhere to attach
  // to, and uploading first would create the orphan this module exists to
  // prevent.
  // Resolved once and pinned. The ledger lookup and the record after the
  // upload must describe the same account, or a credential change mid-publish
  // files the id under one and looks for it under the other. Every request
  // below uses this one credential too: the review summary, the upload, the
  // submission and the notice scope all belong to the same person.
  const actAs = await WorkspaceApi.captureCredentials()
  if (!actAs) throw new NotConfiguredError()
  const binding = await resolveBinding(input.projectDirectory)
  if (!binding) throw new NotLinkedError()
  // The link was resolved with the credential signed in now: it must still be the captured one, or the skill would go
  // to one account's workspace under another account.
  if ((await accountDigest()) !== credentialDigest(actAs.url, actAs.instance, actAs.apiKey)) throw new CredentialsChangedError()
  const scope = await currentScope(actAs)

  // Whether the workspace reviews what members add, asked before anything is uploaded. With review, a member's own skill
  // is submitted for review and a manager's (the owner's or an admin's) is attached directly by the server; with review
  // off only managers add skills. A server without review answers `unsupported`: the skill is attached as before, which
  // needs ownership (such a server has no admins).
  const review = await reviewSummary(binding.datamateId, actAs)
  if (review && !WorkspaceRole.manages(review) && !review.review_enabled)
    throw new ReviewDisabledError(binding.datamateName, review.owner_name)
  // Without review the workspace must be the caller's. Linking needs only visibility, so
  // a project can be bound to a colleague's shared workspace — where the
  // attach would answer 404, on every publish, leaving a skill nothing from
  // the CLI could ever attach. Same rule as the link check: nothing is
  // uploaded until the attach is known to be possible.
  if (!review) await assertOwnsWorkspace(binding.datamateId, binding.datamateName, scope.userId, actAs)

  /** Submit the uploaded skill for review; undefined when the server turns out to have no review (then attached as
   * before by the caller). */
  const submit = async (publicId: string): Promise<PublishReview | undefined> => {
    if (!review) return undefined
    try {
      const result = await ReviewApi.submit(binding.datamateId, { kind: "skill", subject_id: publicId, source: "cli" }, actAs)
      // Remembered as pending, so the owner's decision is noticed even if it lands before the next poll.
      if (result.contribution)
        await ReviewNotices.recordSubmitted(
          ReviewNotices.scopeOf(scope.apiUrl, scope.tenant, `user:${scope.userId}`, binding.datamateId),
          result.contribution,
        )
      return {
        status: result.status,
        attachedDirectly: result.attached_directly,
        duplicate: result.duplicate,
        ownerName: review.owner_name ?? null,
        contribution: result.contribution,
      }
    } catch (err) {
      // Only a manager (owner or admin) falls back to attaching directly when the server turns out to have no review: a
      // member cannot attach, and the fallback would answer 404 and take the upload back. The member's upload is kept
      // and the submission reported as failed.
      if (ReviewApi.unavailable(err) && WorkspaceRole.manages(review)) return undefined
      throw submitError(err, publicId, binding.datamateName, review.owner_name)
    }
  }

  const files = await collectBundle(skillRoot)
  if (files.length === 0) throw new EmptyBundleError()
  const bytes = files.reduce((n, f) => n + Buffer.byteLength(f.content, "utf8"), 0)

  // Both known and adopted IDs use the account, workspace and bundle resolved above.
  const update = async (existing: string, adopted = false): Promise<PublishReport | undefined> => {
    try {
      await altimateRequest<unknown>("PATCH", `/${encodeURIComponent(existing)}`, {
        base: SKILLS_BASE,
        actAs,
        // `replace_bundle` because `files` is the WHOLE bundle every time —
        // `collectBundle` walks the directory, so a path missing from it is a
        // file the user deleted. Without the flag the server refuses any
        // publish that drops a path (409, by design: a partial `files` array
        // from a REST-conventional client used to delete the rest silently).
        // For this client the deletion IS the intent, and saying so is what
        // makes "delete a file, publish again" work at all.
        body: { name: input.name, description: input.description, files, replace_bundle: true },
        allowEmptyBody: true,
        timeoutMs: UPLOAD_TIMEOUT_MS,
        // 403 (someone else's id) and 404 (deleted) are answers: the catch below creates our own. An adopted id has
        // no such fallback, so there they are failures.
        ...(adopted ? {} : { expectedStatuses: [403, 404] }),
      })
      // Adoption is committed only once PATCH succeeds. A failed replacement
      // must still require --replace on the next publish.
      if (adopted)
        await recordPublished(input.skillDirectory, scope, {
          publicId: existing,
          tenant: scope.tenant,
          apiUrl: scope.apiUrl,
          createdBy: scope.userId,
        })
      // Submitted (or attached) on update too: a skill published before this project was linked to its current
      // workspace is otherwise updated but still absent from it, and with review an edit reaches the team only through
      // a new submission.
      const reviewed = await submit(existing)
      if (!reviewed) {
        try {
          await attachToWorkspace(existing, binding.datamateId, actAs)
        } catch (err) {
          throw new AttachFailedError(existing, err)
        }
      }
      return {
        action: "updated",
        publicId: existing,
        name: input.name,
        files: files.length,
        bytes,
        datamateId: binding.datamateId,
        workspaceName: binding.datamateName,
        ...(reviewed ? { review: reviewed } : {}),
      }
    } catch (err) {
      // The skill was deleted in the workspace since we published it. Falling
      // through to create is the useful answer; failing would strand the user
      // with a local id they cannot see or clear.
      // The update path answers 409 for three different things, and calling
      // all of them a name conflict told the user to rename a skill whose name
      // was never the problem — with no way forward, since renaming does not
      // help. Told apart by the server's own message.
      if (err instanceof ConflictError) throw updateConflict(err, input.name)
      // A refusal of the submission (or a failed attach) after a successful upload is reported as is: the update
      // happened, and creating a second skill would not help.
      if (isAfterUpload(err)) throw err
      if (adopted) throw err
      // 403: the id is someone else's. Reachable through the legacy ledger
      // keys, which predate creator scoping — on a shared machine a row
      // written by another user of the same tenant is found and the server
      // refuses the update. Their skill is not ours to touch; create our own,
      // which records under the scoped key and never consults the legacy one
      // again.
      if (err instanceof ForbiddenError) {
        log.info("published skill belongs to another user; creating our own", { publicId: existing })
      } else if (err instanceof NotFoundError) {
        log.info("published skill no longer exists in the workspace; creating it again", {
          publicId: existing,
        })
      } else throw err
    }
  }
  const existing = await knownPublicId(input.skillDirectory, scope, actAs)
  if (existing) {
    const updated = await update(existing)
    if (updated) return updated
  }

  let created: unknown
  try {
    created = await altimateRequest<unknown>("POST", "", {
      base: SKILLS_BASE,
      actAs,
      body: { name: input.name, description: input.description, files },
      timeoutMs: UPLOAD_TIMEOUT_MS,
      // With `--replace` a 409 is an answer: the catch below adopts the user's own same-name skill, and
      // reports the 409 itself when there is none to adopt.
      ...(input.replace ? { expectedStatuses: [409] } : {}),
    })
  } catch (err) {
    // Names are unique per creator server-side. Reached when the same skill was
    // published from another machine, so this one holds no id for it.
    // altimate_change start — learn: `--replace` adopts this user's own same-name skill
    if (err instanceof ConflictError && input.replace) {
      let own: string | null = null
      try {
        own = await findOwnSkillByName(input.name, scope.userId, binding.datamateId, actAs)
      } finally {
        // Recovered only with a skill to adopt; otherwise the 409 is the failure it looked like.
        if (!own) reportUnrecoveredStatus("POST", SKILLS_BASE, "", 409)
      }
      if (!own) throw new SkillNameConflictError(input.name, "create", err.detail)
      const updated = await update(own, true)
      if (updated) return updated
    }
    // altimate_change end
    if (err instanceof ConflictError) throw new SkillNameConflictError(input.name, "create", err.detail)
    throw err
  }

  const publicId = extractPublicId(created)
  if (!publicId) throw new Error("The workspace accepted the skill but did not return an id for it.")

  await recordPublished(input.skillDirectory, scope, {
    publicId,
    tenant: scope.tenant,
    apiUrl: scope.apiUrl,
    createdBy: extractCreatedBy(created) ?? scope.userId,
  })
  // After the id is recorded, deliberately. If the submission or the attach fails, the next
  // publish finds the id, takes the update path, and tries again — rather
  // than creating a second copy and 409ing on the name.
  const reviewed = await submit(publicId)
  if (reviewed)
    return {
      action: "created",
      publicId,
      name: input.name,
      files: files.length,
      bytes,
      datamateId: binding.datamateId,
      workspaceName: binding.datamateName,
      review: reviewed,
    }
  try {
    await attachToWorkspace(publicId, binding.datamateId, actAs)
  } catch (err) {
    // A 404 straight after a create means the workspace refused the
    // attachment outright — not owned, or gone — and retrying will not change
    // that. The skill just created would be an orphan; take it back so
    // nothing is left behind, and say why.
    if (err instanceof NotFoundError) {
      await altimateRequest<unknown>("DELETE", `/${encodeURIComponent(publicId)}`, {
        base: SKILLS_BASE,
        actAs,
        allowEmptyBody: true,
      }).catch((cleanup) => log.warn("could not remove an unattachable skill", { publicId, err: String(cleanup) }))
      await forgetPublished(input.skillDirectory, scope)
      throw new NotWorkspaceOwnerError(binding.datamateName)
    }
    throw new AttachFailedError(publicId, err)
  }
  return {
    action: "created",
    publicId,
    name: input.name,
    files: files.length,
    bytes,
    datamateId: binding.datamateId,
    workspaceName: binding.datamateName,
  }
}

/** The workspace's review summary, or null when the server has no review (an older backend, or a tenant without the
 * tables). Any other failure (offline, 401, the workspace not visible) fails the publish before anything is uploaded. */
async function reviewSummary(datamateId: number, actAs: ActAs): Promise<ReviewApi.Summary | null> {
  try {
    return await ReviewApi.summary(datamateId, actAs)
  } catch (err) {
    if (ReviewApi.unavailable(err)) return null
    throw err
  }
}

/** A failed submission, as the error the surfaces explain. Coded refusals get their own type; everything else
 * (offline, 401/403, a 5xx) says the skill was uploaded and the next publish retries. */
function submitError(err: unknown, publicId: string, workspaceName: string, ownerName?: string | null): Error {
  const code = err instanceof RulesApiError && err.kind === "conflict" ? err.code : undefined
  if (code === "review_disabled") return new ReviewDisabledError(workspaceName, ownerName)
  if (code === "too_many_requests") return new TooManyReviewRequestsError(publicId)
  // altimate_change start — workspace review: request changes
  if (code === "unchanged") return new UnchangedSinceSentBackError(publicId)
  // altimate_change end
  return new SubmitFailedError(publicId, err)
}

/** Errors raised after the upload succeeded: the skill exists, so the update path must not fall through to a create. */
function isAfterUpload(err: unknown): boolean {
  return (
    err instanceof AttachFailedError ||
    err instanceof SubmitFailedError ||
    err instanceof ReviewDisabledError ||
    err instanceof TooManyReviewRequestsError ||
    // altimate_change start — workspace review: request changes
    err instanceof UnchangedSinceSentBackError
    // altimate_change end
  )
}

// altimate_change start — learn: find this user's skill by name for `--replace`
/** The public id of this user's same-name skill, or null unless unique — and null when it is attached only to other
 * workspaces, which an update from here would change too.
 *
 * Looked up among the user's own skills (`mine=true`), not the linked workspace's list: with review, a skill whose first
 * submission was rejected (or is still pending for someone else's view) is attached nowhere, so the workspace list does
 * not name it, and `--replace` must still find it. An older server that ignores `mine` lists more; `created_by` still
 * picks this user's. */
async function findOwnSkillByName(name: string, userId: number, datamateId: number, actAs: ActAs): Promise<string | null> {
  const matches = new Set<string>()
  let expectedPages: number | undefined
  for (let page = 1; page <= 50; page++) {
    const body = await altimateRequest<{ items?: unknown[]; pages?: unknown }>("GET", "", {
      base: SKILLS_BASE,
      actAs,
      query: { mine: "true", page: String(page), size: "50" },
    })
    const pages = typeof body?.pages === "number" ? body.pages : 1
    if (expectedPages !== undefined && pages !== expectedPages)
      throw new Error("The workspace returned inconsistent page counts while finding the skill. Retry publishing.")
    expectedPages = pages
    const items = Array.isArray(body?.items) ? body.items : []
    for (const item of items) {
      const row = item as { name?: unknown; public_id?: unknown; created_by?: unknown }
      if (row.name === name && row.created_by === userId && typeof row.public_id === "string")
        matches.add(row.public_id)
    }
    if (page >= pages || items.length === 0) break
  }
  if (matches.size !== 1) return null
  const [publicId] = [...matches]
  const attached = await attachedWorkspaces(publicId, actAs)
  return attached.length === 0 || attached.includes(datamateId) ? publicId : null
}

/** The workspaces a skill is attached to, from its library detail (`{skill: {...}}`, or flat). A detail without a
 * readable list fails: read as "attached nowhere", it would let `--replace` adopt a skill attached elsewhere, and an
 * attach replace the whole set with this workspace alone. */
async function attachedWorkspaces(publicId: string, actAs: ActAs): Promise<number[]> {
  type Attached = { attached_datamate_ids?: unknown }
  const detail = await altimateRequest<Attached & { skill?: Attached }>("GET", `/${encodeURIComponent(publicId)}`, {
    base: SKILLS_BASE,
    actAs,
  })
  const raw = detail?.skill?.attached_datamate_ids ?? detail?.attached_datamate_ids
  if (!Array.isArray(raw) || !raw.every((n) => Number.isInteger(n)))
    throw new Error("The workspace did not say which workspaces this skill is attached to. Retry publishing.")
  return raw as number[]
}
// altimate_change end

/** One line for a surface to show after a publish. Both the CLI and the TUI
 * say the same thing, so a user moving between them recognises the outcome. */
export function describePublish(report: PublishReport): string {
  const size = report.bytes >= 1024 ? `${Math.round(report.bytes / 1024)}KB` : `${report.bytes}B`
  const detail = `(${report.files} file${report.files === 1 ? "" : "s"}, ${size})`
  const review = report.review
  if (!review) return `${report.action === "created" ? "Published" : "Updated"} "${report.name}" in the workspace ${detail}.`
  // From the server's answer only: what it says the workspace now serves, never what this client expected.
  const name = printable(report.name)
  const workspace = printable(report.workspaceName)
  const owner = review.ownerName ? printable(review.ownerName) : "the workspace owner"
  if (review.duplicate && review.status === "pending")
    return `Already waiting for review: "${name}" was sent to ${owner} with the same content. Nothing new was sent.`
  if (review.duplicate) return `Already approved: "${name}" is in "${workspace}" with the same content. Nothing new was sent.`
  if (review.status === "active") return `Published "${name}" to "${workspace}" ${detail}.`
  return `Sent "${name}" for review to ${owner} ${detail}. It reaches the workspace once approved in the Altimate web app; \`altimate-code workspace review status\` shows where it stands.`
}

/** Every error this module raises on purpose, with its stable code for clients that explain it in their own words
 * (the extension's `/workspace publish`). One table, so a refusal never has a message without a code. */
const PUBLISH_ERRORS: readonly [new (...args: never[]) => Error, string][] = [
  [NotLinkedError, "not_linked"],
  [NotConfiguredError, "not_configured"],
  [CredentialsChangedError, "credentials_changed"],
  [ManagedSkillError, "managed_skill"],
  [NotProjectSkillError, "not_project_skill"],
  [BinaryFileError, "binary_file"],
  [SymlinkError, "symlink"],
  [EmptyBundleError, "empty_bundle"],
  [BundleTooLargeError, "bundle_too_large"],
  [SkillNameConflictError, "name_conflict"],
  [SkillChangedElsewhereError, "changed_elsewhere"],
  [NotWorkspaceOwnerError, "not_workspace_owner"],
  [AttachFailedError, "attach_failed"],
  [ReviewDisabledError, "review_disabled"],
  [TooManyReviewRequestsError, "too_many_requests"],
  // altimate_change start — workspace review: request changes
  [UnchangedSinceSentBackError, "unchanged"],
  // altimate_change end
  [SubmitFailedError, "submit_failed"],
]

/** A stable code for an error this module raised on purpose; null for any other error. */
export function publishErrorCode(err: unknown): string | null {
  return PUBLISH_ERRORS.find(([type]) => err instanceof type)?.[1] ?? null
}

/** The message for an error this module raised on purpose, or null for one it
 * did not — a surface shows the former as-is (each already says what to do)
 * and wraps the latter as a failure. */
export function explainPublishError(err: unknown): string | null {
  return publishErrorCode(err) !== null && err instanceof Error ? err.message : null
}

/** Which of the update path's conflicts this is. The server distinguishes them
 * in its detail; this module's typed errors then carry advice that fits.
 * Anything unrecognised keeps the server's own words rather than being
 * relabelled — a wrong explanation is worse than a bare one. */
function updateConflict(err: ConflictError, skillName: string): Error {
  const detail = err.detail.message ?? ""
  if (/already have a skill named/i.test(detail)) return new SkillNameConflictError(skillName, "rename", err.detail)
  if (/changed while you were editing/i.test(detail)) return new SkillChangedElsewhereError(skillName)
  return err
}

/** The skill's real directory, once it has passed. Exported for its test:
 * the boundary rule has to hold for every caller, and a root of `/` — the
 * sentinel a project with no git carries — is not a boundary at all. */
export function assertProjectSkill(projectRoot: string, skillDirectory: string): string {
  // The boundary is the root's REAL path, resolved once and used for both
  // checks below. A filesystem root would contain everything: both callers
  // substitute the session directory for the `/` sentinel, and this refuses
  // it in case one forgets, since the failure mode is publishing anything
  // on the machine. Judged after resolving — a root that is a symbolic link
  // to `/` is `/` for the containment comparison, so it must be refused on
  // the same value that comparison uses.
  let root: string
  try {
    root = realpathSync(projectRoot)
  } catch {
    root = path.resolve(projectRoot)
  }
  if (root === path.parse(root).root) throw new NotProjectSkillError(skillDirectory)
  const lexical = path.resolve(skillDirectory)
  let real: string
  try {
    real = realpathSync(lexical)
  } catch {
    // Absent: `collectBundle` fails on it in a moment with a better message.
    return lexical
  }
  // "The root is a link" is judged on the LAST component only: the parent's
  // real path plus the skill's own name must equal the skill's real path.
  // Comparing the whole path to its lexical form would call every skill on
  // macOS a link, since `/var` and `/tmp` are links to `/private/...`.
  let parentReal: string
  try {
    parentReal = realpathSync(path.dirname(lexical))
  } catch {
    return lexical
  }
  if (real !== path.join(parentReal, path.basename(lexical))) throw new NotProjectSkillError(skillDirectory)
  const rel = path.relative(root, real)
  // Parent traversal exactly, not any name that begins with two dots: a
  // skill directory literally named `..foo` is inside the project.
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
    throw new NotProjectSkillError(skillDirectory)
  return real
}

/** Refuse before upload when the bound workspace is not the caller's. Read
 * from the same list the picker uses, which carries each workspace's owner. A
 * list that omits the owner (an older server) cannot answer, and the attach
 * itself then decides — with the compensation on the create path. */
async function assertOwnsWorkspace(datamateId: number, datamateName: string, userId: number, actAs: ActAs): Promise<void> {
  const workspaces = await WorkspaceApi.listDatamates(actAs)
  const ws = workspaces.find((w) => w.id === datamateId)
  if (ws?.ownerId !== undefined && ws.ownerId !== userId) throw new NotWorkspaceOwnerError(datamateName)
}

function extractCreatedBy(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null
  const direct = (payload as { created_by?: unknown }).created_by
  if (typeof direct === "number") return direct
  const nested = (payload as { skill?: { created_by?: unknown } }).skill?.created_by
  return typeof nested === "number" ? nested : null
}

async function forgetPublished(skillDir: string, scope: LedgerScope): Promise<void> {
  return withLedger(async () => {
    try {
      const ledger = await readLedger()
      delete ledger[ledgerKey(skillDir, scope)]
      Filesystem.writeJsonAtomic(ledgerPath(), ledger)
    } catch (err) {
      log.warn("could not forget an unattachable skill's id", { err: String(err) })
    }
  })
}

/** Accepts the documented `{public_id}` and a `{skill: {public_id}}` envelope, so
 * a compat wrapper on either side does not strand the id — the same tolerance
 * `skill-sync` applies to the list and detail shapes. */
function extractPublicId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const direct = (payload as { public_id?: unknown }).public_id
  if (typeof direct === "string" && direct) return direct
  const nested = (payload as { skill?: { public_id?: unknown } }).skill?.public_id
  if (typeof nested === "string" && nested) return nested
  return null
}
