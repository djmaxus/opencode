import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Environment, makeMemoryDriver } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { VcsJjPlugin } from "@opencode/core/plugin/vcs/jj"
import { AbsolutePath } from "@opencode/core/schema"
import { Vcs } from "@opencode/core/vcs"
import fc from "fast-check"
import { emptyPatch, MAX_TOTAL_PATCH_BYTES } from "@opencode/core/vcs/patch"
import { Workspace } from "@opencode/schema/workspace"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { AppProcess } from "@opencode/util/process"
import { location } from "./fixture/location"
import { tmpdir, withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { host } from "./plugin/host"

const provide = (directory: string) =>
  Effect.provide(
    LayerNode.compile(LayerNode.group([Vcs.node, AppProcess.node, Environment.node, Location.node, FSUtil.node]), {
      replacements: [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
      ],
    }),
  )

const activate = Effect.fnUntraced(function* (run?: AppProcess.Interface["run"]) {
  const vcs = yield* Vcs.Service
  const context = host()
  const input = { ...context, vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload } }
  if (run) {
    const proc = yield* AppProcess.Service
    yield* VcsJjPlugin.activate(input, () => "jj").pipe(Effect.provideService(AppProcess.Service, { ...proc, run }))
  } else {
    yield* VcsJjPlugin.Plugin.effect(input)
  }
  return vcs
})

const result = (stdout = "", stdoutTruncated = false): AppProcess.RunResult => ({
  command: "jj",
  exitCode: 0,
  stdout: Buffer.from(stdout),
  stdoutTruncated,
  stderr: Buffer.alloc(0),
  stderrTruncated: false,
})

// Only the subprocess is substituted: exercise real discovery, registration and Vcs decoding without JJ on PATH.
const withMarker = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  withTempDir((tmp) =>
    Effect.promise(() => fs.mkdir(path.join(tmp.path, ".jj", "working_copy"), { recursive: true })).pipe(
      Effect.andThen(body.pipe(provide(tmp.path))),
    ),
  )

describe("Jujutsu provider contract", () => {
  const suffix = fc.constantFrom("plain", "two words", "文件", "a b/c", "résumé", "[x]", "-dash", "🦊")
  const line = fc.constantFrom("", "diff --git a/path b/path", "+++ hello", "--- old", "@@ -1 +2 @@", "λ", "\t ", "🦊")

  it.live("keeps generated patches with their files across byte limits", () =>
    withMarker(
      Effect.gen(function* () {
        let response = result()
        const vcs = yield* activate(() => Effect.succeed(response))
        const change = fc.record({ name: suffix, lines: fc.array(line, { minLength: 1, maxLength: 6 }) })
        yield* Effect.promise(() =>
          fc.assert(
            fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 8 }), fc.nat(), async (changes, n) => {
              const files = changes.map(({ name, lines }, i) => {
                const file = `${i}-${name}.txt`
                const patch = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((s) => `+${s}\n`).join("")}`
                return { file, status: "added" as const, patch, additions: lines.length, deletions: 0 }
              })
              const header = files.map((f) => `A ${f.additions} 0 ${f.file}`).join("\0") + "\0\0"
              const text = header + files.map((f) => f.patch).join("")
              response = result(text)
              expect(await Effect.runPromise(vcs.diff("working"))).toEqual(files)

              const bytes = Buffer.from(text)
              const headerSize = Buffer.byteLength(header)
              const ends = files.map(
                (_, i) =>
                  headerSize +
                  Buffer.byteLength(
                    files
                      .slice(0, i + 1)
                      .map((f) => f.patch)
                      .join(""),
                  ),
              )
              // Bias some limits around the boundary where JJ's split sees the next patch header.
              const fileIndex = n % ends.length
              const boundaryPosition = ends[fileIndex]
              // Test at positions -2 to +2 around the boundary to ensure patches are kept intact
              const boundaryOffset = (n % 5) - 2
              const boundary = boundaryPosition + boundaryOffset
              const limit = Math.max(0, Math.min(bytes.length - 1, boundary))
              response = { ...result("", true), stdout: bytes.subarray(0, limit) }
              if (limit < headerSize) {
                expect(await Effect.runPromise(Effect.flip(vcs.diff("working")))).toMatchObject({
                  message: "Incomplete Jujutsu file list",
                })
                return
              }
              const rows = await Effect.runPromise(vcs.diff("working"))
              expect(rows).toHaveLength(files.length)
              for (const [i, { patch, ...file }] of files.entries()) {
                expect(rows[i]).toMatchObject(file)
                const complete = i < files.length - 1 && ends[i] + "diff --git a/".length <= limit
                expect(rows[i].patch).toBe(complete ? patch : emptyPatch(file.file))
              }
            }),
            { seed: 31122026, numRuns: Number(process.env.OPENCODE_JJ_FUZZ_RUNS ?? 300) },
          ),
        )
      }),
    ),
  )

  it.live("never runs local JJ for a remote location with a matching host path", () =>
    withMarker(
      Effect.gen(function* () {
        const remote = Environment.workspace(Workspace.ID.make("wrk_remote_jj"), makeMemoryDriver())
        let calls = 0
        const vcs = yield* activate(() => {
          calls++
          return Effect.succeed(result())
        }).pipe(Effect.provideService(Environment.Service, remote))
        expect(yield* vcs.info()).toEqual({ branch: {} })
        expect(calls).toBe(0)
      }),
    ),
  )

  it.live("preserves an explicit provider and restores JJ when the override is disposed", () =>
    withMarker(
      Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        const override = yield* vcs.transform((editor) => {
          editor.add({
            id: "manual",
            name: "Manual",
            info: () => Effect.succeed({ branch: { current: "chosen" } }),
            branches: () => Effect.succeed([]),
            status: () => Effect.succeed([]),
            diff: () => Effect.succeed([]),
          })
          editor.default.set("manual")
        })
        yield* activate(() => Effect.succeed(result()))
        expect(yield* vcs.info()).toEqual({ provider: "manual", branch: { current: "chosen" } })
        yield* override.dispose
        expect(yield* vcs.info()).toEqual({ provider: "jj", branch: {} })
      }),
    ),
  )

  it.live("probes without snapshotting, rejects unsupported comparisons and batches each read", () =>
    withMarker(
      Effect.gen(function* () {
        const calls: string[][] = []
        const vcs = yield* activate((command, options) => {
          if (command._tag !== "StandardCommand") throw new Error("Expected a single JJ command")
          const args = command.args.map(String)
          calls.push(args)
          expect(command.options.stdin).toBe("ignore")
          if (calls.length === 1) {
            expect(args).toContain("--ignore-working-copy")
            expect(args).toContain("none()")
            expect(options?.timeout).toBeDefined()
            return Effect.succeed(result())
          }
          expect(args).toContain("@")
          expect(args).not.toContain("--ignore-working-copy")
          expect(options?.maxOutputBytes).toBe(MAX_TOTAL_PATCH_BYTES)
          return Effect.succeed(result("\0\0"))
        })
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.branches()).toEqual([])
        for (const mode of ["working", "branch", "committed"] as const) {
          const options = mode === "committed" ? {} : { base: "main" }
          expect(yield* vcs.diff(mode, options).pipe(Effect.flip)).toBeInstanceOf(Vcs.DiffError)
        }
        expect(calls).toHaveLength(1)
        expect(yield* vcs.status()).toEqual([])
        expect(calls[1].at(-1)).not.toContain(".git(")
        expect(yield* vcs.diff("working", { context: 7 })).toEqual([])
        expect(calls[2].at(-1)).toContain(".git(7)")
        expect(calls).toHaveLength(3)
      }),
    ),
  )

  it.live("rejects missing or extra patch records instead of assigning the wrong file", () =>
    withMarker(
      Effect.gen(function* () {
        let output = ""
        const vcs = yield* activate(() => Effect.succeed(result(output)))
        const patch = "diff --git a/one b/one\n+first\n"
        for (const text of [`A 1 0 one\0A 1 0 two\0\0${patch}`, `A 1 0 one\0\0${patch}${patch}`]) {
          output = text
          expect(yield* vcs.diff("working").pipe(Effect.flip)).toMatchObject({ message: "Inconsistent Jujutsu diff" })
        }
      }),
    ),
  )

  it.live("retains complete patches and all counts when a later patch exceeds the byte budget", () =>
    withMarker(
      Effect.gen(function* () {
        const header = "R 1 1 moved\0C 2 0 copy\0D 0 3 gone\0\0"
        const first = "diff --git a/old b/moved\nrename from old\nrename to moved\n"
        const vcs = yield* activate((command) => {
          if (command._tag === "StandardCommand" && command.args.includes("--ignore-working-copy")) {
            return Effect.succeed(result())
          }
          return Effect.succeed(result(header + first + "diff --git a/src b/copy\n+part", true))
        })
        const rows = yield* vcs.diff("working")
        expect(rows.map(({ file, status, additions, deletions }) => [file, status, additions, deletions])).toEqual([
          ["moved", "modified", 1, 1],
          ["copy", "added", 2, 0],
          ["gone", "deleted", 0, 3],
        ])
        expect(rows[0].patch).toBe(first)
        expect(rows[1].patch).toContain("--- copy")
        expect(rows[1].patch).not.toContain("+part")
        expect(rows[2].patch).toContain("--- gone")
      }),
    ),
  )

  it.live("propagates review interruption to AppProcess.run", () =>
    withMarker(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        let interrupted = false
        const vcs = yield* activate((command) => {
          if (command._tag === "StandardCommand" && command.args.includes("--ignore-working-copy")) {
            return Effect.succeed(result())
          }
          return Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.succeed(result("\0\0")).pipe(Effect.delay("2 seconds"))),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true
              }),
            ),
          )
        })
        const fiber = yield* vcs.diff("working").pipe(Effect.forkScoped())
        yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"))
        yield* Fiber.interrupt(fiber)
        expect(interrupted).toBeTrue()
      }),
    ),
  )
})

const describeJj = Bun.which("jj") ? describe : describe.skip

// Read the stored commit without letting our assertion snapshot pending edits.
const revision = (directory: string) =>
  $`jj --ignore-working-copy log --no-graph -r @ -T commit_id`.cwd(directory).text()

const referenceDiff = (dir: string, context: number) =>
  $`jj --ignore-working-copy --color=never --config=diff.git.show-path-prefix=true --config=ui.log-word-wrap=false diff --git --context ${context}`
    .cwd(dir)
    .text()

describeJj("Jujutsu working change", () => {
  const suffix = fc.constantFrom("plain", "two words", "文件", "a b/c", "résumé", "[x]", "-dash", "🦊")
  const line = fc.constantFrom("", "diff --git a/path b/path", "+++ hello", "--- old", "@@ -1 +2 @@", "λ", "\t ", "🦊")

  it.live("matches real JJ for generated working changes", () =>
    Effect.promise(() => {
      const contents = fc.array(line, { maxLength: 6 }).map((lines) => lines.join("\n"))
      const change = fc.record({ name: suffix, before: fc.option(contents), after: fc.option(contents) })
      return fc.assert(
        fc.asyncProperty(
          fc.boolean(),
          fc.nat(12),
          fc.array(change, { minLength: 1, maxLength: 8 }),
          async (colocated, context, changes) => {
            await using tmp = await tmpdir()
            const dir = tmp.path
            await $`jj git init ${colocated ? "--colocate" : "--no-colocate"} .`.cwd(dir).quiet()
            const files = changes.map((entry, i) => {
              // Keep different files from looking like copies or renames of each other.
              const tag = (value: string | null) =>
                value === null
                  ? null
                  : value === ""
                    ? ""
                    : value
                        .split("\n")
                        .map((line) => `f${i}:${line}`)
                        .join("\n")
              return { ...entry, file: `${i}-${entry.name}.txt`, before: tag(entry.before), after: tag(entry.after) }
            })
            const write = async (file: string, content: string) => {
              const target = path.join(dir, file)
              await fs.mkdir(path.dirname(target), { recursive: true })
              await Bun.write(target, content)
            }
            for (const { file, before } of files) {
              if (before !== null) await write(file, before)
            }
            await $`jj new`.cwd(dir).quiet()
            for (const { file, before, after } of files) {
              if (after !== null) await write(file, after)
              else if (before !== null) await fs.unlink(path.join(dir, file))
            }
            const rows = await Effect.runPromise(
              Effect.gen(function* () {
                const vcs = yield* activate()
                expect((yield* vcs.info()).provider).toBe("jj")
                const rows = yield* vcs.diff("working", { context })
                expect(yield* vcs.status()).toEqual(rows.map(({ patch, ...file }) => file))
                return rows
              }).pipe(provide(dir), Effect.scoped),
            )
            const expected = files
              .filter((f) => f.before !== f.after)
              .map(({ file, before, after }): { file: string; status: "added" | "deleted" | "modified" } => ({
                file,
                status: before === null ? "added" : after === null ? "deleted" : "modified",
              }))
            expect(rows.map(({ file, status }) => ({ file, status }))).toEqual(expected)
            for (const row of rows) {
              const header = row.patch.split("\n", 1)[0]
              expect(header.startsWith("diff --git ")).toBeTrue()
              expect(header.endsWith(` b/${row.file}`)).toBeTrue()
            }
            expect(rows.map((row) => row.patch).join("")).toBe(await referenceDiff(dir, context))
          },
        ),
        { seed: 20261231, numRuns: Number(process.env.OPENCODE_JJ_REAL_FUZZ_RUNS ?? 12) },
      )
    }),
  )

  it.live("leaves pending edits untouched until a review and respects JJ tracking rules", () =>
    withTempDir(({ path: dir }) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await $`jj git init --no-colocate .`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, ".gitignore"), "ignored\n")
          await $`jj new`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, "ignored"), "invisible")
          await fs.writeFile(path.join(dir, "pending"), "first\n")
        })
        const before = yield* Effect.promise(() => revision(dir))
        const vcs = yield* activate()
        expect(yield* vcs.info()).toEqual({ provider: "jj", branch: {} })
        expect(yield* vcs.base()).toBeNull()
        expect(yield* vcs.branches()).toEqual([])
        expect(yield* Effect.promise(() => revision(dir))).toBe(before)
        const [first] = yield* vcs.diff("working")
        expect(first.patch).toContain("+first")
        expect(yield* Effect.promise(() => revision(dir))).not.toBe(before)
        yield* Effect.promise(() => fs.appendFile(path.join(dir, "pending"), "second\n"))
        expect(yield* vcs.status()).toEqual([{ file: "pending", status: "added", additions: 2, deletions: 0 }])
        expect((yield* vcs.diff("branch"))[0].patch).toContain("+first\n+second")
      }).pipe(provide(dir)),
    ),
  )

  it.live("matches jj diff byte for byte for mixed files and requested context", () =>
    withTempDir(({ path: dir }) =>
      Effect.gen(function* () {
        const name = "résumé with spaces.txt"
        yield* Effect.promise(async () => {
          await $`jj git init --colocate .`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, name), "first\nold\nlast\n")
          await fs.writeFile(path.join(dir, "gone"), "remove\n")
          await $`jj new`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, name), "first\nnew\nlast\n")
          await fs.unlink(path.join(dir, "gone"))
          await fs.writeFile(path.join(dir, "binary"), Buffer.from([0, 255, 1]))
          await fs.writeFile(path.join(dir, "empty"), "")
          await fs.writeFile(path.join(dir, "literal"), "diff --git a/fake b/fake\n+++content\nno final newline")
        })
        const vcs = yield* activate()
        for (const context of [0, 2]) {
          const rows = yield* vcs.diff("working", { context })
          const expected = yield* Effect.promise(() => referenceDiff(dir, context))
          expect(rows.map((row) => row.patch).join("")).toBe(expected)
          expect(rows.map(({ file, status, additions, deletions }) => [file, status, additions, deletions])).toEqual([
            ["binary", "added", 0, 0],
            ["empty", "added", 0, 0],
            ["gone", "deleted", 0, 1],
            ["literal", "added", 3, 0],
            [name, "modified", 1, 1],
          ])
          for (const row of rows) expect(row.patch).toStartWith(`diff --git a/${row.file} b/${row.file}\n`)
          expect(rows[1].patch).toContain("new file mode")
          expect(rows[3].patch).toContain("+diff --git a/fake b/fake")
          expect(rows[4].patch.includes(" first\n")).toBe(context > 0)
        }
      }).pipe(provide(dir)),
    ),
  )

  it.live("follows @ when editing an earlier change instead of showing its descendants", () =>
    withTempDir(({ path: dir }) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await $`jj git init --colocate .`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, "parent"), "earlier\n")
          await $`jj new`.cwd(dir).quiet()
          await fs.writeFile(path.join(dir, "child"), "later\n")
        })
        const vcs = yield* activate()
        expect((yield* vcs.diff("branch")).map((row) => row.file)).toEqual(["child"])
        yield* Effect.promise(async () => {
          await $`jj edit @-`.cwd(dir).quiet()
        })
        expect((yield* vcs.diff("branch")).map((row) => row.file)).toEqual(["parent"])
        expect((yield* vcs.status()).map((row) => row.file)).toEqual(["parent"])
      }).pipe(provide(dir)),
    ),
  )

  it.live("shows a conflict resolution, not the unresolved merge inherited from the parents", () =>
    withTempDir(({ path: dir }) =>
      Effect.gen(function* () {
        const file = path.join(dir, "story")
        yield* Effect.promise(async () => {
          await $`jj git init --no-colocate .`.cwd(dir).quiet()
          await fs.writeFile(file, "base\n")
          await $`jj new`.cwd(dir).quiet()
          await fs.writeFile(file, "left\n")
          await $`jj bookmark create left -r @`.cwd(dir).quiet()
          await $`jj new @-`.cwd(dir).quiet()
          await fs.writeFile(file, "right\n")
          await $`jj new left @`.cwd(dir).quiet()
          expect(await $`jj log --no-graph -r @ -T conflict`.cwd(dir).text()).toBe("true")
        })
        const vcs = yield* activate()
        expect(yield* vcs.diff("working")).toEqual([])
        yield* Effect.promise(() => fs.writeFile(file, "resolved\n"))
        const rows = yield* vcs.diff("working", { context: 3 })
        expect(rows).toHaveLength(1)
        const expected = yield* Effect.promise(() => referenceDiff(dir, 3))
        expect(expected).toContain("+resolved")
        expect(rows[0]).toMatchObject({ file: "story", status: "modified", patch: expected })
      }).pipe(provide(dir)),
    ),
  )

  it.live("uses the linked workspace, never the primary checkout sharing its store", () =>
    withTempDir(({ path: dir }) => {
      const primary = path.join(dir, "primary")
      const linked = path.join(dir, "linked")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await $`jj git init --no-colocate ${primary}`.quiet()
          await $`jj workspace add ${linked}`.cwd(primary).quiet()
          await fs.writeFile(path.join(primary, "primary-only"), "not ours")
          await fs.writeFile(path.join(linked, "linked-only"), "ours")
        })
        const before = yield* Effect.promise(() => revision(primary))
        const vcs = yield* activate()
        expect((yield* vcs.status()).map((row) => row.file)).toEqual(["linked-only"])
        expect((yield* vcs.diff("working")).map((row) => row.file)).toEqual(["linked-only"])
        expect(yield* Effect.promise(() => revision(primary))).toBe(before)
      }).pipe(provide(linked))
    }),
  )

  it.live("does not snapshot an enclosing workspace when the inner marker disappears", () =>
    withTempDir(({ path: outer }) => {
      const inner = path.join(outer, "inner")
      return Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await $`jj git init --no-colocate .`.cwd(outer).quiet()
          await $`jj git init --no-colocate ${inner}`.quiet()
          await fs.writeFile(path.join(outer, "pending"), "do not track")
        })
        const vcs = yield* activate()
        expect((yield* vcs.info()).provider).toBe("jj")
        const before = yield* Effect.promise(() => revision(outer))
        yield* Effect.promise(() => fs.rename(path.join(inner, ".jj"), path.join(outer, "detached")))
        expect(yield* vcs.status()).toEqual([])
        expect(yield* vcs.diff("working").pipe(Effect.flip)).toMatchObject({ message: "Jujutsu workspace changed" })
        expect(yield* Effect.promise(() => revision(outer))).toBe(before)
      }).pipe(provide(inner))
    }),
  )
})
