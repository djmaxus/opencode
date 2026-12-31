export * as VcsJjPlugin from "./jj.js"

import os from "os"
import path from "path"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { type Context, define } from "@opencode/plugin/effect/plugin"
import type { VcsDiffInput } from "@opencode/plugin/effect/vcs"
import type { FileStatus } from "@opencode/schema/vcs"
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

  yield* ctx.vcs.transform((editor) => {
    editor.add({
      id: "jj",
      name: "Jujutsu",
      info: () => Effect.succeed({ branch: {} }),
      branches: () => Effect.succeed([]),
      status: () => read().pipe(Effect.map((result) => result.files)),
      diff: Effect.fn("VcsJj.diff")(function* (input) {
        if (input.mode === "committed" || input.base !== undefined) {
          return yield* new DiffError({ message: "Jujutsu only supports reviewing the current change" })
        }
        const { files, patches } = yield* read(input)
        return files.map((file, i) => ({ ...file, patch: patches[i] }))
      }),
    })
    if (!editor.default.get()) editor.default.set("jj")
  })
})

export const Plugin = define({
  id: "opencode.vcs.jj",
  effect: activate,
})
