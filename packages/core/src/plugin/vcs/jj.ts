export * as VcsJjPlugin from "./jj.js"

import os from "os"
import path from "path"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { type Context, define } from "@opencode/plugin/effect/plugin"
import type { VcsDiffInput } from "@opencode/plugin/effect/vcs"
import type { FileStatus, Base } from "@opencode/schema/vcs"
import type { FileDiff } from "@opencode/schema/file-diff"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { Environment } from "../../environment/index.js"
import { Location } from "../../location.js"
import { which } from "../../util/which.js"
import { DiffError } from "../../vcs.js"
import { emptyPatch, MAX_TOTAL_PATCH_BYTES } from "../../vcs/patch.js"

// Both renderers walk the same tree diff in order. Keep names out of patch parsing
// and get counts and hunks from one snapshot, even when @ has multiple parents.
// File reads are relative to the open location; Git patch headers stay repo-relative.
const stats = String.raw`self.diff(".").stat().files().map(|e| e.status_char() ++ " " ++ e.lines_added() ++ " " ++ e.lines_removed() ++ " " ++ e.path()).join("\0") ++ "\0\0"`

// Template to get the local bookmark name on a revision (the parent of @)
// Using map().join() instead of first() for compatibility with jj 0.30.0+
const parentBookmarkTemplate = `self.local_bookmarks().map(|b| b.name()).join(",")`

// Template to get the default remote bookmark (main@origin or master@origin)
// Simplified for compatibility - returns empty string as fallback is handled by local bookmark
const defaultBookmarkTemplate = `""`

export const discover = Effect.fn("VcsJj.discover")(function* (directory: string, home: string, lookup = which) {
  const fs = yield* FSUtil.Service
  const cwd = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
  if (!cwd) return
  const [marker] = yield* fs
    .up({ targets: [".jj", ".git", ".hg"], start: cwd, mode: "first" })
    .pipe(Effect.orElseSucceed(() => []))
  if (!marker || path.basename(marker) !== ".jj" || !(yield* fs.isDir(path.join(marker, "working_copy")))) return
  // A status request can snapshot a whole dotfiles repo, even through a symlink.
  const root = path.dirname(marker)
  const canonicalHome = yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => undefined))
  if (!canonicalHome || !path.relative(root, canonicalHome)) return
  const jj = lookup("jj")
  if (jj) return { root, directory: cwd, jj }
})

export const activate = Effect.fn("VcsJjPlugin")(function* (ctx: Context, lookup = which) {
  const environment = yield* Environment.Service
  if (!environment.local) return
  const location = yield* Location.Service
  const fs = yield* FSUtil.Service
  // Select a review provider, not a different project ID or Git worktree.
  const workspace = yield* discover(location.directory, os.homedir(), lookup)
  if (!workspace) return
  const proc = yield* AppProcess.Service
  const args = [
    "-R",
    workspace.root,
    "--no-pager",
    "--color=never",
    "--config=ui.log-word-wrap=false",
    "--config=diff.git.show-path-prefix=true",
  ]
  const log = (revision: string, template: string, ...flags: string[]) =>
    ChildProcess.make(workspace.jj, [...args, ...flags, "log", "--no-graph", "-r", revision, "-T", template], {
      cwd: workspace.directory,
      stdin: "ignore",
    })
  const patch = (context: number) => `${stats} ++ self.diff(".").git(${context})`
  // Compile both templates without snapshotting or rendering any changes.
  const probe = yield* proc
    .run(log("none()", patch(0), "--ignore-working-copy"), {
      timeout: "5 seconds",
      maxOutputBytes: 4096,
      maxErrorBytes: 4096,
    })
    .pipe(Effect.orElseSucceed(() => undefined))
  if (probe?.exitCode !== 0) return

  // Helper to run a log command and get trimmed stdout, returning empty string on failure
  const runLog = (revision: string, template: string) =>
    proc.run(log(revision, template), { maxOutputBytes: 4096 }).pipe(
      Effect.map((r) => r.stdout.toString("utf8").trim()),
      Effect.catchCause(() => Effect.succeed("")),
    )

  // Get the review base for JJ: finds the local bookmark on the parent of @,
  // or falls back to the default remote bookmark (main@origin or master@origin)
  const base = Effect.fn("VcsJj.base")(function* () {
    // First, try to get the local bookmark on the parent of @
    const parentBookmark = yield* runLog("@-", parentBookmarkTemplate)
    if (parentBookmark) {
      // Get the commit ID that the bookmark points to
      // Use bookmarks() revset (not bookmark() which doesn't exist in jj 0.30.0)
      const bookmarkRef = yield* runLog(`bookmarks(${parentBookmark})`, `self.change_id()`)
      if (bookmarkRef) {
        return { name: parentBookmark, ref: bookmarkRef, source: "reflog" as const } satisfies Base
      }
    }

    // Fall back to the default remote bookmark (main@origin or master@origin)
    const defaultBookmark = yield* runLog("none()", defaultBookmarkTemplate)
    if (defaultBookmark) {
      const bookmarkRef = yield* runLog(`bookmarks(${defaultBookmark})`, `self.change_id()`)
      if (bookmarkRef) {
        return { name: defaultBookmark, ref: bookmarkRef, source: "default" as const } satisfies Base
      }
    }

    return null
  })

  const read = Effect.fn("VcsJj.read")(function* (input?: VcsDiffInput) {
    const current = yield* discover(location.directory, os.homedir(), () => workspace.jj).pipe(
      Effect.provideService(FSUtil.Service, fs),
    )
    if (current?.root !== workspace.root || current.directory !== workspace.directory) {
      return yield* new DiffError({ message: "Jujutsu workspace changed" })
    }
    const result = yield* proc.run(log("@", input ? patch(input.context) : stats), {
      maxOutputBytes: input?.maxOutputBytes ?? MAX_TOTAL_PATCH_BYTES,
    })
    if (result.exitCode !== 0) return yield* new DiffError({ message: "Could not read the Jujutsu working copy" })
    const text = result.stdout.toString("utf8")
    const end = text.indexOf("\0\0")
    if (end < 0) return yield* new DiffError({ message: "Incomplete Jujutsu file list" })
    const body = text.slice(end + 2)
    // JJ emits filenames verbatim, including newlines followed by 'diff --git '.
    const patches = body ? body.split(/(?<=\n)(?=diff --git a\/)/) : []
    if (result.stdoutTruncated) patches.pop()
    const files: FileStatus[] = []
    for (const line of end ? text.slice(0, end).split("\0") : []) {
      const match = /^([AMDRC]) (\d+) (\d+) (.+)$/s.exec(line)
      if (!match) return yield* new DiffError({ message: "Invalid Jujutsu file status" })
      const [, code, added, removed, file] = match
      if (input && file.includes("\ndiff --git a/")) {
        return yield* new DiffError({ message: "Jujutsu path contains a literal patch boundary" })
      }
      if (input && result.stdoutTruncated && files.length >= patches.length) patches.push(emptyPatch(file))
      files.push({
        file: path.relative(workspace.directory, path.join(workspace.root, file)).split(path.sep).join("/"),
        additions: Number(added),
        deletions: Number(removed),
        status: code === "A" || code === "C" ? "added" : code === "D" ? "deleted" : "modified",
      })
    }
    if (body && !result.stdoutTruncated && !body.startsWith("diff --git a/")) {
      return yield* new DiffError({ message: "Invalid Jujutsu patch" })
    }
    if (input && !result.stdoutTruncated && files.length !== patches.length) {
      return yield* new DiffError({ message: "Inconsistent Jujutsu diff" })
    }
    return { files, patches }
  })

  // Read diff against a specific base revision (fork point)
  const readAgainstBase = Effect.fn("VcsJj.readAgainstBase")(function* (
    baseRef: string,
    input?: VcsDiffInput,
  ) {
    const current = yield* discover(location.directory, os.homedir(), () => workspace.jj).pipe(
      Effect.provideService(FSUtil.Service, fs),
    )
    if (current?.root !== workspace.root || current.directory !== workspace.directory) {
      return yield* new DiffError({ message: "Jujutsu workspace changed" })
    }
    // Use fork_point(@ | baseRef) to find the merge base, then diff from there to @
    const forkPointRevset = `fork_point(@ | ${baseRef})`
    const diffTemplate = `${stats} ++ self.diff(".").git(${input?.context ?? 3})`
    const result = yield* proc.run(log(forkPointRevset, diffTemplate), {
      maxOutputBytes: input?.maxOutputBytes ?? MAX_TOTAL_PATCH_BYTES,
    })
    if (result.exitCode !== 0) return yield* new DiffError({ message: "Could not read Jujutsu diff against base" })
    const text = result.stdout.toString("utf8")
    const end = text.indexOf("\0\0")
    if (end < 0) return yield* new DiffError({ message: "Incomplete Jujutsu file list" })
    const body = text.slice(end + 2)
    const patches = body ? body.split(/(?<=\n)(?=diff --git a\/)/) : []
    if (result.stdoutTruncated) patches.pop()
    const files: FileStatus[] = []
    for (const line of end ? text.slice(0, end).split("\0") : []) {
      const match = /^([AMDRC]) (\d+) (\d+) (.+)$/s.exec(line)
      if (!match) return yield* new DiffError({ message: "Invalid Jujutsu file status" })
      const [, code, added, removed, file] = match
      if (input && file.includes("\ndiff --git a/")) {
        return yield* new DiffError({ message: "Jujutsu path contains a literal patch boundary" })
      }
      if (input && result.stdoutTruncated && files.length >= patches.length) patches.push(emptyPatch(file))
      files.push({
        file: path.relative(workspace.directory, path.join(workspace.root, file)).split(path.sep).join("/"),
        additions: Number(added),
        deletions: Number(removed),
        status: code === "A" || code === "C" ? "added" : code === "D" ? "deleted" : "modified",
      })
    }
    if (body && !result.stdoutTruncated && !body.startsWith("diff --git a/")) {
      return yield* new DiffError({ message: "Invalid Jujutsu patch" })
    }
    if (input && !result.stdoutTruncated && files.length !== patches.length) {
      return yield* new DiffError({ message: "Inconsistent Jujutsu diff" })
    }
    return { files, patches }
  })

  // Read diff for committed changes (from fork point to the base bookmark target)
  const readCommitted = Effect.fn("VcsJj.readCommitted")(function* (
    baseRef: string,
    input?: VcsDiffInput,
  ) {
    const current = yield* discover(location.directory, os.homedir(), () => workspace.jj).pipe(
      Effect.provideService(FSUtil.Service, fs),
    )
    if (current?.root !== workspace.root || current.directory !== workspace.directory) {
      return yield* new DiffError({ message: "Jujutsu workspace changed" })
    }
    // For committed: diff from fork_point(@ | baseRef) to baseRef
    const forkPointRevset = `fork_point(@ | ${baseRef})`
    const diffTemplate = `${stats} ++ self.diff(".").git(${input?.context ?? 3})`
    const result = yield* proc.run(log(`${forkPointRevset}..${baseRef}`, diffTemplate), {
      maxOutputBytes: input?.maxOutputBytes ?? MAX_TOTAL_PATCH_BYTES,
    })
    if (result.exitCode !== 0) return yield* new DiffError({ message: "Could not read Jujutsu committed diff" })
    const text = result.stdout.toString("utf8")
    const end = text.indexOf("\0\0")
    if (end < 0) return yield* new DiffError({ message: "Incomplete Jujutsu file list" })
    const body = text.slice(end + 2)
    const patches = body ? body.split(/(?<=\n)(?=diff --git a\/)/) : []
    if (result.stdoutTruncated) patches.pop()
    const files: FileStatus[] = []
    for (const line of end ? text.slice(0, end).split("\0") : []) {
      const match = /^([AMDRC]) (\d+) (\d+) (.+)$/s.exec(line)
      if (!match) return yield* new DiffError({ message: "Invalid Jujutsu file status" })
      const [, code, added, removed, file] = match
      if (input && file.includes("\ndiff --git a/")) {
        return yield* new DiffError({ message: "Jujutsu path contains a literal patch boundary" })
      }
      if (input && result.stdoutTruncated && files.length >= patches.length) patches.push(emptyPatch(file))
      files.push({
        file: path.relative(workspace.directory, path.join(workspace.root, file)).split(path.sep).join("/"),
        additions: Number(added),
        deletions: Number(removed),
        status: code === "A" || code === "C" ? "added" : code === "D" ? "deleted" : "modified",
      })
    }
    if (body && !result.stdoutTruncated && !body.startsWith("diff --git a/")) {
      return yield* new DiffError({ message: "Invalid Jujutsu patch" })
    }
    if (input && !result.stdoutTruncated && files.length !== patches.length) {
      return yield* new DiffError({ message: "Inconsistent Jujutsu diff" })
    }
    return { files, patches }
  })

  // Read diff for branch mode (committed + working)
  const readBranch = Effect.fn("VcsJj.readBranch")(function* (
    baseRef: string,
    input?: VcsDiffInput,
  ) {
    const current = yield* discover(location.directory, os.homedir(), () => workspace.jj).pipe(
      Effect.provideService(FSUtil.Service, fs),
    )
    if (current?.root !== workspace.root || current.directory !== workspace.directory) {
      return yield* new DiffError({ message: "Jujutsu workspace changed" })
    }
    // For branch: diff from fork_point(@ | baseRef) to @ (includes both committed and working)
    const forkPointRevset = `fork_point(@ | ${baseRef})`
    const diffTemplate = `${stats} ++ self.diff(".").git(${input?.context ?? 3})`
    const result = yield* proc.run(log(`${forkPointRevset}..@`, diffTemplate), {
      maxOutputBytes: input?.maxOutputBytes ?? MAX_TOTAL_PATCH_BYTES,
    })
    if (result.exitCode !== 0) return yield* new DiffError({ message: "Could not read Jujutsu branch diff" })
    const text = result.stdout.toString("utf8")
    const end = text.indexOf("\0\0")
    if (end < 0) return yield* new DiffError({ message: "Incomplete Jujutsu file list" })
    const body = text.slice(end + 2)
    const patches = body ? body.split(/(?<=\n)(?=diff --git a\/)/) : []
    if (result.stdoutTruncated) patches.pop()
    const files: FileStatus[] = []
    for (const line of end ? text.slice(0, end).split("\0") : []) {
      const match = /^([AMDRC]) (\d+) (\d+) (.+)$/s.exec(line)
      if (!match) return yield* new DiffError({ message: "Invalid Jujutsu file status" })
      const [, code, added, removed, file] = match
      if (input && file.includes("\ndiff --git a/")) {
        return yield* new DiffError({ message: "Jujutsu path contains a literal patch boundary" })
      }
      if (input && result.stdoutTruncated && files.length >= patches.length) patches.push(emptyPatch(file))
      files.push({
        file: path.relative(workspace.directory, path.join(workspace.root, file)).split(path.sep).join("/"),
        additions: Number(added),
        deletions: Number(removed),
        status: code === "A" || code === "C" ? "added" : code === "D" ? "deleted" : "modified",
      })
    }
    if (body && !result.stdoutTruncated && !body.startsWith("diff --git a/")) {
      return yield* new DiffError({ message: "Invalid Jujutsu patch" })
    }
    if (input && !result.stdoutTruncated && files.length !== patches.length) {
      return yield* new DiffError({ message: "Inconsistent Jujutsu diff" })
    }
    return { files, patches }
  })

  const buildDiffResult = (files: FileStatus[], patches: string[]): readonly FileDiff.Info[] =>
    files.map((file, i) => ({ ...file, patch: patches[i] }))

  yield* ctx.vcs.transform((editor) => {
    editor.add({
      id: "jj",
      name: "Jujutsu",
      info: () => Effect.succeed({ branch: {} }),
      base: () => base(),
      branches: () => Effect.succeed([]),
      status: () => read().pipe(Effect.map((result) => result.files)),
      diff: Effect.fn("VcsJj.diff")(function* (input: VcsDiffInput) {
        // Determine the base ref to use
        // input.base is a string ref (like "main" or "refs/heads/main")
        // If not provided, get the default base object and use its ref
        const baseRef = input.base ?? (yield* base())?.ref
        if ((input.mode === "committed" || input.mode === "branch") && !baseRef) {
          return yield* new DiffError({ message: "Choose a review base" })
        }
        if (input.base !== undefined && !input.base) {
          // Explicit base was provided but it's empty string - treat as no base
          return yield* new DiffError({ message: "Choose a review base" })
        }

        if (input.mode === "working") {
          if (baseRef) {
            const { files, patches } = yield* readAgainstBase(baseRef, input)
            return buildDiffResult(files, patches)
          }
          const { files, patches } = yield* read(input)
          return buildDiffResult(files, patches)
        }

        if (input.mode === "committed") {
          const { files, patches } = yield* readCommitted(baseRef!, input)
          return buildDiffResult(files, patches)
        }

        if (input.mode === "branch") {
          const { files, patches } = yield* readBranch(baseRef!, input)
          return buildDiffResult(files, patches)
        }

        return yield* new DiffError({ message: `Unknown diff mode: ${input.mode}` })
      }),
    })
    if (!editor.default.get()) editor.default.set("jj")
  })
})

export const Plugin = define({
  id: "opencode.vcs.jj",
  effect: activate,
})