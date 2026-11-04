# Security Audit – @faigle/node-red-contrib-directory

Date: 2026-11-04 · Scope: `src/directory-action.{js,html}`, `src/directory-transfer.{js,html}`, `src/directory-watch.{js,html}` (chokidar 4.0.3) · Threat model: msg/runtime data untrusted, flow author trusted.

## Summary

| ID         | Severity | Category                               | Title                                                                                                                                                                  | Status                       |
| ---------- | -------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| SEC-DIR-01 | Low      | Path traversal                         | Dynamic mode and msg-typed paths give msg unrestricted create/list/delete/copy/move; the sidebar help has no warning                                                   | Open                         |
| SEC-DIR-02 | Low      | Path traversal                         | No guard against recursively deleting or moving the filesystem root, the home directory or the working directory                                                       | Open                         |
| SEC-DIR-03 | Low      | Path traversal / Resource exhaustion   | directory-watch follows symlinks out of the watched root (Depth ≥ 1); symlink loops multiply the watched set                                                           | Open                         |
| SEC-DIR-04 | Low      | Resource exhaustion                    | Synchronous, uncapped list/copy/delete of msg-chosen trees block the event loop                                                                                        | Open                         |
| SEC-DIR-05 | Low      | SSRF / Path traversal                  | Windows UNC and device-namespace paths are not rejected                                                                                                                | Open (not verified on Linux) |
| SEC-DIR-06 | Info     | Resource exhaustion / Dependency usage | directory-watch forces stat polling of every entry; `useFsEvents` has no effect in chokidar 4                                                                          | Open                         |
| SEC-DIR-07 | Info     | Path traversal                         | Verified: literal msg paths, NUL rejection, boolean-only recursion, symlink-safe delete/copy, no msg-set mode, no prototype pollution, watch source not msg-controlled | Guarded                      |
| SEC-DIR-08 | Info     | Command injection                      | Verified: no `child_process`/`eval`; shell metacharacters stay literal                                                                                                 | Guarded                      |
| SEC-DIR-09 | Info     | Authorization                          | Verified: no HTTP endpoints, no credentials                                                                                                                            | Guarded                      |

No High or Medium findings. The nodes do not claim a containment boundary, so nothing bypasses an intended restriction except the watched root of directory-watch through symlinks (SEC-DIR-03), which needs local filesystem access.

## Findings

### SEC-DIR-01 – Dynamic mode and msg-typed paths give msg unrestricted directory operations

- **Severity / Category**: Low (documented by-design behavior) / Path traversal
- **Location**: `src/directory-action.js:59-63` (dynamic `msg.file.action`, `msg.file.path`, `msg.file.recursive`), `:90`, `:100`, `:112`; `src/directory-transfer.js:62-69` (dynamic `action`, `source`, `destination`, `recursive`), `:92`, `:110`, `:117-126`; help text `src/directory-action.html:191`, `src/directory-transfer.html:177`
- **Precondition**: **Load from msg.file** is enabled, or a static Source/Destination uses type `msg` (or a JSONata expression built from msg data), and the msg carries untrusted data.
- **Impact**: Paths are only `path.normalize`d; absolute paths and `..` are accepted and there is no base-directory option, so the flow author cannot express a boundary. msg can create directories anywhere, list any directory, recursively delete any tree the runtime account can write (including the Node-RED user directory with `flows.json`, `flows_cred.json` and `.config.runtime.json`), copy any readable tree anywhere (for example into a directory served by `httpStatic`) and move directories. In dynamic mode msg also chooses `recursive`. The static default for Recursive is on (`config.recursive !== false`, `src/directory-action.js:31`), so a static delete node with a msg-typed source deletes recursively unless the author unticks it. The README ("Errors and operational boundaries") says the paths are not sandboxed and that untrusted input must be validated. The sidebar help, which is what flow authors read in the editor, says nothing about it.
- **Evidence**: test `SEC-DIR-01 [open] the help of every input node warns that msg-supplied paths are not sandboxed` in `test/security_spec.js`. The SEC-DIR-02 tests show a delete and a move of arbitrary paths succeeding.
- **Recommendation**: Add an optional allowlist root ("Base directory" per node, or a runtime setting such as `RED.settings.faigleDirectoryRoots`). When it is set, resolve every path against it, `realpath` the longest existing prefix and reject results outside it, so `..`, absolute paths and symlinks cannot escape. Add a sentence to the directory-action and directory-transfer help: "With Load from msg.file the message can name any path the Node-RED user can access. Paths are not sandboxed."

### SEC-DIR-02 – No guard against recursively deleting or moving the filesystem root, home or working directory

- **Severity / Category**: Low (defense in depth) / Path traversal
- **Location**: `src/directory-action.js:100` (`fs.rmSync(targetPath, { recursive, force: true })`), `:104`; `src/directory-transfer.js:117` (`renameSync`), `:120-126` (cross-device copy, then `rmSync` of the source)
- **Precondition**: A delete with recursive `true` (dynamic `msg.file.recursive: true`, or the static default) and a msg-chosen path; or a move with a msg-chosen source.
- **Impact**: `msg.file = { action: 'delete', path: '/', recursive: true }` reaches `fs.rmSync('/', { recursive: true, force: true })`. Node has no preserve-root, so everything the account may delete is removed. `path: '.'` empties the Node-RED working directory: reproduced on a sandbox stand-in, `rmSync('.')` removes every entry and only then fails with `EINVAL` on `.` itself, so the node reports an error after the damage is done. The home directory, the user directory and their ancestors can be deleted or moved away (`renameSync`) the same way. A blank or `.` path from a buggy upstream node is enough. No attacker is needed.
- **Evidence**: tests in `test/security_spec.js`, each run without `.skip` and failing for the stated reason:
    - `SEC-DIR-02 [open] a recursive delete of the filesystem root is refused before any removal`. The test fs records the blocked `rmSync('/')`.
    - `SEC-DIR-02 [open] a recursive delete of the home directory is refused`. Uses a `$HOME` stand-in; the directory is deleted.
    - `SEC-DIR-02 [open] a recursive delete of the working directory is refused`. Uses a `process.chdir` stand-in; the directory is emptied.
    - `SEC-DIR-02 [open] moving the home directory away is refused`.
- **Recommendation**: Before `rmSync`, `rmdirSync`, `renameSync` or a move fallback, `realpath` the target and refuse it when it is a filesystem root (`path.parse(p).root === p`), `os.homedir()`, `process.cwd()`, `RED.settings.userDir`, or an ancestor of one of these. Report a coded error (for example `PROTECTED_PATH`). Consider an explicit editor opt-in ("allow recursive delete from msg") for dynamic mode.

### SEC-DIR-03 – directory-watch follows symlinks out of the watched root

- **Severity / Category**: Low / Path traversal, Resource exhaustion
- **Location**: `src/directory-watch.js:82-93` (`chokidar.watch` options; `followSymlinks` is not set, so chokidar's default `true` applies, `node_modules/chokidar/index.js:247`)
- **Precondition**: The flow author set Depth ≥ 1. Someone who can create entries in the watched tree creates a symlink to a directory outside it: a local user, a share client with symlink support, or an upstream flow that extracts archives containing symlinks into the folder.
- **Impact**: The node emits `add`/`change`/`delete` events whose `msg.file.path` lies under `watched/link/…` but refers to files outside the watched root, with `fs.Stats` of the targets. Downstream nodes that read, move or upload `msg.file.path` then work on files outside the intended directory, for example `link -> /etc` or `link -> ~/.node-red`. A symlink to an ancestor (`loop -> ..` or `-> /`) makes chokidar walk that whole tree up to Depth, and each level duplicates it. Reproduced on a sandbox tree with one such link: 4 events at depth 0, 8 at depth 1 and 19 at depth 3. Under forced polling (SEC-DIR-06) every entry becomes a stat poller. Depth 0 (the default) does not descend through directory symlinks. A file symlink in the root is reported at any depth, with the stats of its target.
- **Evidence**: test `SEC-DIR-03 [open] directory-watch does not report entries reached through a symlink out of the watched root`. Without `.skip` it reports `watched/link/keep.txt`, `watched/link/sub` and `watched/link/sub/nested.txt`.
- **Recommendation**: Pass `followSymlinks: false`, or expose the option with a default of off. Symlinks are then reported as entries with `lstat` stats. Document that downstream readers should check `msg.file.stats.isSymbolicLink()`. Optionally drop events whose `realpath` lies outside the watched root.

### SEC-DIR-04 – Synchronous, uncapped operations on msg-chosen trees

- **Severity / Category**: Low / Resource exhaustion
- **Location**: `src/directory-action.js:90`, `:100`, `:112`; `src/directory-transfer.js:92`, `:110`, `:117-126`
- **Precondition**: A msg-chosen path (dynamic or msg-typed), or a large tree at a configured path.
- **Impact**: Every operation is synchronous on the main thread. `readdirSync` returns all entry names of a directory in one array, with no cap or paging. `cpSync` and `rmSync` walk entire trees. A message such as `{ action: 'copy', source: '/usr', destination: '/tmp/x', recursive: true }` blocks all flows and the editor for the whole copy and can fill the disk. The work is bounded by existing data: `cpSync` does not dereference symlinks, refuses FIFOs, sockets and devices, and refuses to copy a directory into itself (guarded). Close cannot interrupt a running operation.
- **Evidence**: code review. The bounding properties are covered by SEC-DIR-07 guards.
- **Recommendation**: Use `fs.promises` (`rm`, `cp`, `opendir` with streamed iteration) so the event loop stays responsive. Add optional limits (maximum entries for list, maximum entries or bytes for copy) and stop at the next step once the node closes.

### SEC-DIR-05 – Windows UNC and device-namespace paths are not rejected

- **Severity / Category**: Low / SSRF, Path traversal
- **Location**: `src/directory-action.js:72`, `src/directory-transfer.js:79-80` (`path.normalize` is the only processing)
- **Precondition**: The runtime runs on Windows, and the path comes from msg.
- **Impact**: `\\attacker\share\x`, or `//attacker/share/x`, which `path.win32.normalize` turns into the same UNC path (checked), makes Windows open an SMB session to a host the attacker chooses. That exposes the service account's NTLM challenge-response (capture or relay). The `\\?\` and `\\.\` device namespaces bypass normal path parsing.
- **Evidence**: not reproducible on this Linux host. Only the `path.win32.normalize` behavior was checked.
- **Recommendation**: On `win32`, reject paths whose parsed root starts with `\\` (UNC and device namespace) unless the flow author explicitly allows them.

### SEC-DIR-06 – directory-watch forces polling; dead `useFsEvents` option

- **Severity / Category**: Info / Resource exhaustion, Dependency usage
- **Location**: `src/directory-watch.js:88` (`usePolling: true`), `:90` (`useFsEvents: true`), `:91`
- **Precondition**: A watched folder with many entries, or one that untrusted parties can fill.
- **Impact**: chokidar polls every watched entry at its default 100 ms interval (binary files every 1000 ms), so CPU and I/O grow with the entry count. Every filesystem event becomes one message, with no rate limit or batching. `useFsEvents` is not a chokidar 4 option and has no effect.
- **Evidence**: code review; `node_modules/chokidar/index.js:245` (default interval).
- **Recommendation**: Default to native events and offer polling as an option for network shares, with a configurable interval. Remove `useFsEvents`. Consider batching or rate limiting events.

### SEC-DIR-07 – Verified path-handling properties (guards)

- **Severity / Category**: Info / Path traversal
- **Location**: `src/directory-action.js:49-63`, `:93`, `:106`, `:113`; `src/directory-transfer.js:48-69`, `:111`, `:129`; `src/directory-watch.js:204`
- **Evidence**: `[guard]` tests in `test/security_spec.js`:
    - dynamic mode uses `msg.file.path` literally; `msg.file.pathType` and `msg.file.sourceType` are ignored, so msg cannot make the node evaluate `env`, `global` or `jsonata`
    - a msg-typed source value is used literally and not evaluated again
    - a NUL byte in the path is rejected (`ERR_INVALID_ARG_VALUE`) before anything is created
    - a non-boolean `msg.file.recursive` (`'false'`, `'true'`, `1`, `{}`) never enables a recursive delete; Node's option validation throws `ERR_INVALID_ARG_TYPE`
    - a recursive delete removes a symlink inside the tree, not its target, and deleting a path that is itself a symlink removes only the link
    - a recursive copy keeps symlinks as links, does not dereference them and does not walk symlink loops; copying a directory into its own subdirectory is rejected (`ERR_FS_CP_EINVAL`)
    - msg cannot set the mode of a created directory (`msg.file.mode: 0o7777` is ignored)
    - an own `__proto__` key in `msg.file` does not pollute `Object.prototype`; merges use object spread
    - directory-watch has no input, and its source types exclude `msg`

### SEC-DIR-08 – No command execution (guards)

- **Severity / Category**: Info / Command injection
- **Evidence**: `SEC-DIR-08 [guard] no child_process, eval or shell is used by any node` (source scan) and `SEC-DIR-08 [guard] shell metacharacters and option-like names are used as literal names` (`$(touch pwned)`, `a;touch pwned`, `` `touch pwned` ``, `--recursive`).

### SEC-DIR-09 – No HTTP endpoints or credentials (guards)

- **Severity / Category**: Info / Authorization
- **Evidence**: `SEC-DIR-09 [guard] the nodes register no HTTP admin or HTTP node endpoints` loads every node module with a recording `RED` and scans the JS and HTML for `httpAdmin`/`httpNode`.

## Category review

### SSRF

No network code: the nodes require only `fs`, `path`, `chokidar` and `@faigle/node-red-runtime-utils`. The only outbound effect is Windows SMB for UNC paths (SEC-DIR-05). Result: no SSRF on POSIX.

### Path traversal

| Node               | msg-controllable inputs                                                                                                                                         | Root/base concept                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| directory-action   | dynamic: `msg.file.action`, `.path`, `.recursive` (`src/directory-action.js:59-63`); static: Source when typed `msg` or JSONata                                 | none                                              |
| directory-transfer | dynamic: `msg.file.action`, `.source`, `.destination`, `.recursive` (`src/directory-transfer.js:62-69`); static: Source/Destination when typed `msg` or JSONata | none                                              |
| directory-watch    | none: no input; source evaluated once at deploy without msg (`src/directory-watch.js:204`)                                                                      | watched root (escapable via symlinks, SEC-DIR-03) |

- `..`, absolute paths, symlinks and drive forms are accepted as given. No restriction exists to bypass (SEC-DIR-01), and no guard protects root, home or cwd (SEC-DIR-02).
- Symlinks: delete and copy do not follow links inside trees (guarded). `mkdirSync` and `readdirSync` follow symlinked path components by design.
- There is no overwrite flag. `cpSync` keeps its default `force: true`, so existing destination files are overwritten. `renameSync` replaces an existing empty directory.
- NUL bytes are rejected by Node (guarded). Windows forms: SEC-DIR-05.
- Static typed inputs are checked against a whitelist before evaluation (`src/directory-action.js:49-57`, `src/directory-transfer.js:48-60`). Dynamic mode never evaluates msg values as typed inputs (guarded).
- Runtime file names reported by directory-watch cannot contain path separators. `msg.file.path` therefore stays under the watched root, except through symlinks.
- Prototype pollution: only object spreads of msg data (guarded). Output paths come from the editor and go through `RED.util.setMessageProperty`.

### Command injection

No `child_process`, `vm`, `eval` or `new Function`. Paths reach only `fs` APIs, so leading `-` and shell metacharacters have no meaning (SEC-DIR-08 guards). The ignore pattern is an editor-supplied regular expression applied to runtime basenames. A catastrophic-backtracking pattern combined with crafted file names could stall the event loop, but the pattern comes from the trusted author (Info).

### Resource exhaustion

- Recursive delete of protected directories: SEC-DIR-02.
- Symlink expansion of the watch: SEC-DIR-03.
- Synchronous uncapped operations: SEC-DIR-04.
- Polling cost: SEC-DIR-06.
- Close handling is clean:
    - directory-action and directory-transfer set `closing` and skip output after close.
    - directory-watch closes the chokidar watcher and ignores late events (`src/directory-watch.js:44-56`), and starts no watcher when close happens during source evaluation.
    - The status helper clears its single timer on close.
    - Exactly one watcher exists per node, and none is created per message. `test/close_spec.js` covers these paths.

### TLS handling

Not applicable: no network connections.

### Authorization

- No `RED.httpAdmin`/`RED.httpNode` routes and no `credentials` (SEC-DIR-09).
- Examples contain no secrets.
- Status text and errors include paths and native error messages, which editor users and Catch nodes see. A msg sender who receives the error output can probe whether paths exist (Info). Dynamic list already discloses names by design.

### Dependency usage

- chokidar 4.0.3: `followSymlinks` default `true` (SEC-DIR-03), forced `usePolling` and a no-op `useFsEvents` (SEC-DIR-06). `atomic: true` and the `ignored` callback are harmless.
- Node `fs`:
    - `rmSync({ force: true })` hides `ENOENT`, which is documented.
    - `cpSync` defaults are `dereference: false` (safe) and `verbatimSymlinks: false`. With the latter, relative links are rewritten to absolute targets: `loop -> ..` became an absolute link to the source's parent in a sandbox check (Info).
- `@faigle/node-red-runtime-utils@0.6.9`: `getTypedProperty` is only called with editor-chosen types in static mode, so msg cannot select a type.

## Test mocking review

| External dependency                  | How tests replace it                                                                                                                                                         | file:line                                                                                                                                                                                                                                                                                                    | Network guard result |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| Filesystem (directory nodes)         | Real fs under per-run work dirs in `test/data/…` or `os.tmpdir()`; typed-input and close tests give the nodes a confining fs facade that rejects paths outside the case root | `test/directory-action_spec.js:11`, `test/directory-transfer_spec.js:11`, `test/directory-watch_spec.js:11`, `test/characterization_spec.js:40`, `test/close_spec.js:31-61`, `test/typed-inputs_spec.js:102-146`, `test/examples_spec.js:16`; new `test/security_spec.js` (mkdtemp sandbox and confining fs) | no attempts          |
| chokidar                             | Real chokidar on local temp dirs; replaced by a fake watcher via `require.cache` in close and typed-input tests                                                              | `test/close_spec.js:339`, `test/typed-inputs_spec.js:529`, `test/typed-inputs_spec.js:721`                                                                                                                                                                                                                   | no attempts          |
| Node-RED runtime / HTTP              | `node-red-node-test-helper` in-process, admin server on `127.0.0.1` port 0                                                                                                   | `node_modules/node-red-node-test-helper/index.js:100-101`                                                                                                                                                                                                                                                    | loopback only        |
| git / npm / npx (husky hook)         | Fake shell scripts on `PATH` in a temp fixture; hook run with `sh -e`                                                                                                        | `test/pre-commit_spec.js:14-50`, `:62`                                                                                                                                                                                                                                                                       | no attempts          |
| Chromium / Playwright (visual tests) | Not part of `npm test` (`test/visual/*.spec.js` does not match `*_spec.js`); local server on `127.0.0.1`                                                                     | `test/visual/server.js:69`                                                                                                                                                                                                                                                                                   | not run              |

No test needs real credentials, external network, Docker or external binaries; the package has no external services. Orchestrator baseline: 174 passing plain and under the network guard, no `directory.net.jsonl` written (no non-loopback attempts). `test/security_spec.js` under the guard: 14 passing, 6 pending, empty log.

## Dependencies

`npm audit` was run on 2026-11-04 against the committed `package-lock.json`: 66 advisories in
total. The lockfile was **not** changed. A concurrent session is editing `package.json` and dev
dependencies in this package, so dependency fixes are deferred until that work lands.

**Shipped runtime tree** (`dependencies`): None. The runtime dependencies (`@faigle/node-red-runtime-utils`, `chokidar`) have no open advisories.

**Dev / host tree**: 66 advisories (2 critical, 20 high, 40 moderate, 4 low), all reached through the `node-red@5.0.4` devDependency locked in this package. npm counts them even with `--omit=dev`, because `@faigle/node-red-runtime-utils` declares `node-red` as a peer, so npm also flags the helper itself. The most severe:

- `jsonata` 2.0.6: several critical "arbitrary code execution via crafted JSONata
  expressions" advisories, plus `$toMillis` resource exhaustion (fixed in 2.2.1).
- `proxy-addr` 2.0.7: critical IP spoofing (fixed in 2.0.8).
- High: `node-red` / `@node-red/*`, `undici`, `multer`, `body-parser`, `follow-redirects`, `axios`, `brace-expansion`, `tar`, `js-yaml`, `fast-uri`.

These packages are not shipped (the `files` whitelist contains no `node_modules`, and Node-RED is
the host), but the advisories still matter in two places:

- In the test environment.
- On every Node-RED host this package runs on. The nodes' `jsonata` typed inputs are evaluated by
  the host's `@node-red/util`. Under this audit's threat model only the flow author writes
  expressions, but msg data flows into them. Run on Node-RED ≥ 5.0.8 (or ≥ 4.1.16 on the 4.x
  line), and consider raising the documented minimum accordingly.

**Fix (deferred, run once the concurrent dev-dependency work is done)**:

```sh
npm update node-red            # devDependency ^5.0.1 → 5.0.9 (newest 5.x)
npm audit && npm test
```

`npm audit fix --dry-run` currently aborts with `EALLOWREMOTE`. npm 12.2.1's default
`allow-remote=none` refuses the `npm` tarball that `@node-red/registry` depends on. If the
targeted updates above hit the same error, deciding whether to relax `allow-remote` for that
install is a maintainer decision. It was not changed during this audit.
