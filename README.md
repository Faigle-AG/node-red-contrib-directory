# @faigle/node-red-contrib-directory

Node-RED nodes for working with filesystem directories.

This package provides three storage nodes for common directory operations:

- **directory-action** — create, delete, or list directories
- **directory-transfer** — move, rename, or copy directories
- **directory-watch** — watch directories for file and directory changes

This package was generated from [node-red-contrib-template](https://github.com/Faigle-AG/node-red-contrib-_template_).

## Nodes

## Importable examples

See [examples](examples/README.md) for eight action, transfer and watch flows. Fixtures live under `./node-red-examples/directory`; watcher directories must exist before deploying the watcher. Tests run the shipped wiring with real filesystem operations and watch events in temporary directories.

Editor **Source**, **Destination** and **Target** labels distinguish paths from writable properties; saved field names and output shapes are unchanged.

### directory-action

Creates, deletes, or lists directories. The recursive option controls parent creation and descendant removal.

Supported actions:

- `create`
- `delete`
- `list`

Dynamic input example:

```js
msg.file = {
    action: 'list',
    path: '/tmp/example',
};
return msg;
```

For `list`, the configured output property receives a metadata object with a `contents` array of child names. For example, **Output To: msg.payload** puts those names at `msg.payload.contents`; the editor default **msg.file.content** puts them at `msg.file.content.contents`.

For `create` and `delete`, the configured output property is set to `true` on success and metadata is merged into `msg.file`. See the storage protocol below for output defaults and error behavior.

Options under **Limits and access** (also used with **Load from msg.file**; msg cannot change them):

| Option                                       | Default | Effect                                                                                                                                                                                                                                                |
| -------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Base directory** (`baseDir`)               | empty   | Empty: no restriction. Set: relative paths resolve against it, and every path must stay inside it, lexically and after `realpath` of the path (or of its nearest existing parent). Anything else fails with `PATH_OUTSIDE_BASE` before it is touched. |
| **Max entries** (`maxEntries`)               | 100000  | List fails with `TOO_MANY_ENTRIES` when the directory has more names. A recursive delete counts the tree first and removes nothing when it has more entries. `0` means no limit.                                                                      |
| **Allow Windows network paths** (`allowUnc`) | off     | Windows only: UNC paths (`\\server\share`, `//server/share`) fail with `UNC_PATH_NOT_ALLOWED` unless enabled. Device paths (`\\?\`, `\\.\`, `NUL`, `COM1`, …) always fail with `DEVICE_PATH_NOT_ALLOWED`.                                             |

A delete always refuses the filesystem or drive root, the home directory, the working directory (`.`), the Node-RED user directory and every directory that contains one of them (`PROTECTED_PATH`), also through `..` segments and symbolic links.

---

### directory-transfer

Moves, renames, or copies directories.

Supported actions:

- `move` (also used to rename)
- `copy`

Dynamic copy example:

```js
msg.file = {
    action: 'copy',
    source: '/tmp/source-folder',
    destination: '/tmp/archive/source-folder',
    recursive: true,
};
return msg;
```

Dynamic move / rename example:

```js
msg.file = {
    action: 'move',
    source: '/tmp/source-folder',
    destination: '/tmp/renamed-folder',
};
return msg;
```

Output metadata is written to `msg.file`:

```js
msg.file = {
    filetype: 'directory',
    action: 'copy',
    source: '/tmp/source-folder',
    destination: '/tmp/archive/source-folder',
    path: '/tmp/archive/source-folder',
    dir: '/tmp/archive',
    base: 'source-folder',
    name: 'source-folder',
    ext: '',
};
```

> Use `directory-action` to delete directories; directory-transfer has no delete action.

directory-transfer has the same **Limits and access** options as directory-action. With a **Base directory**, both source and destination must stay inside it. **Max entries** applies to the source tree of a recursive copy, including the copy step of a cross-device move; nothing is copied when the tree is larger. A move refuses the same protected directories as a delete.

---

### directory-watch

Watches a directory and emits messages when files or directories are added, changed, or deleted.

Supported event types:

- `add`
- `change`
- `delete`

Supported item filters:

- files
- directories

The node has no input and one output.

Example output:

```js
msg.file = {
    action: 'add',
    filetype: 'file',
    source: '/tmp/watch',
    path: '/tmp/watch/example.txt',
    dir: '/tmp/watch',
    base: 'example.txt',
    name: 'example',
    ext: '.txt',
    stats: {},
};
```

## Watch Options

### Folder

Directory path to watch.

### Events

Select which events emit messages:

- Add
- Change
- Delete

### Types

Select which filesystem item types emit messages:

- Files
- Directories

### Ignore pattern

Optional regular expression for file names to ignore.

Only the base file name is checked, not the full path.

### Depth

Maximum subdirectory depth to watch.

Use `0` to watch only the configured root directory.

### Await write finish

Waits until a file size stabilizes before emitting an event.

This is useful when files are copied or written slowly.

### Threshold

Stability threshold in milliseconds for `awaitWriteFinish`.

Default:

```text
2000
```

### On start ignore files in folder

When enabled, existing files are ignored when the watcher starts.

### Follow symlinks

Off by default. A symbolic link inside the watched folder, to a file or to a directory, is then reported as one entry with `filetype: 'file'` (it is emitted under **Files**, not **Directories**) and with the stats of the link itself (`msg.file.stats.isSymbolicLink()` is `true`); delete events of links also report `file`, with `stats: null`. The watcher does not descend into a linked directory, and changes to the content behind a link are not reported, only changes to the link itself. A watched folder that is itself a symlink to a directory is still watched, with event paths under the configured path. Downstream nodes that read `msg.file.path` still follow the link, so check `stats.isSymbolicLink()` when the folder is writable by others.

> **Warning:** With **Follow symlinks** and **Depth** 1 or more, anyone who can create a symlink in the watched folder can make the node report and watch files outside it, and a link to a parent folder multiplies the watched tree.

### Use polling and Poll interval

Polling stays on by default, as before: it also works on network shares and container bind mounts, where native file events are often missing. It costs a `stat` per watched entry every **Poll interval** milliseconds (default `100`; binary files at least every 1000 ms), so CPU and I/O grow with the number of entries. On local disks, turn polling off to use native events, or raise the interval.

## Storage Message Protocol (msg.file)

Directory requests use **`msg.file`**, not `msg.dir`. The `dir` field inside returned metadata is the parent-directory string. Local file nodes and Azure Files directory nodes use the same action vocabulary, but existing list shapes, output defaults and backend behavior differ as documented below.

### Requests and typed fields

Enable **Load from msg.file** on directory-action or directory-transfer to supply the operation fields dynamically. Configured output routing remains active. directory-watch has no input port and therefore has no dynamic request mode.

| Node               | Action                     | Required dynamic fields           | Optional fields               |
| ------------------ | -------------------------- | --------------------------------- | ----------------------------- |
| directory-action   | `create`, `delete`, `list` | `action`, `path`                  | `recursive` for create/delete |
| directory-transfer | `copy`, `move`             | `action`, `source`, `destination` | `recursive`                   |

Use exact lowercase names. `delete` belongs to **directory-action**, not directory-transfer. Send boolean `recursive` explicitly for dynamic requests; omitted dynamic flags do not inherit the editor checkbox. For create, recursive enables parent creation; for delete, descendant removal; for copy, tree copying. For move it also controls creating destination parents, and is used by cross-device copy/delete fallback. Listing remains one level regardless of this flag.

```js
// directory-action, Load from msg.file enabled
msg.file = { action: 'create', path: '/data/archive/2026', recursive: true };
return msg;
```

```js
// directory-action, Load from msg.file enabled; Output To: msg.payload
msg.file = { action: 'list', path: '/data/archive' };
return msg;
// The result object is msg.payload; item names are msg.payload.contents.
```

```js
// directory-transfer, Load from msg.file enabled
msg.file = {
    action: 'copy',
    source: '/data/in',
    destination: '/data/archive/in',
    recursive: true,
};
return msg;
```

Input-driven paths support `msg`, `flow`, `global`, `str`, `jsonata`, and `env`. Configured outputs support `msg`, `flow`, and `global`. Watch sources omit `msg` because they are evaluated at startup without an input message. Ignored-file patterns are regular expressions matched against the basename. An invalid pattern reports a SyntaxError once through `node.error` with failed status. The node is created, but no watcher starts; correct the pattern and redeploy.

#### Typed-input reference

These are the types offered by each field. Defaults below are for newly configured editor nodes; they are not migration rules for older saved flows.

| Node                 | Field                           | Offered types                                    | Editor default         |
| -------------------- | ------------------------------- | ------------------------------------------------ | ---------------------- |
| `directory-action`   | `source`                        | `msg`, `flow`, `global`, `str`, `jsonata`, `env` | `str`, empty           |
| `directory-action`   | `property` (Output To)          | `msg`, `flow`, `global`                          | `msg`, `file.content`  |
| `directory-transfer` | `source`                        | `msg`, `flow`, `global`, `str`, `jsonata`, `env` | `str`, empty           |
| `directory-transfer` | `destination`                   | `msg`, `flow`, `global`, `str`, `jsonata`, `env` | `str`, empty           |
| `directory-watch`    | `source` (Folder)               | `flow`, `global`, `str`, `jsonata`, `env`        | `str`, empty           |
| `directory-watch`    | `target` (Output To)            | `msg`, `flow`, `global`                          | `msg`, `file`          |
| `directory-watch`    | `ignoredFiles` (Ignore pattern) | `re`                                             | `re`, empty (disabled) |

Input selectors read values; output selectors name writable destinations. For `flow` and `global`, a named context store uses Node-RED's encoded key syntax, for example `#:(storeName)::result`. Configure the named store in Node-RED; its availability and persistence remain the context backend's responsibility.

**Watch startup:** Folder is evaluated once, without an incoming message. JSONata and callback-based context reads are supported. The watcher starts only after source evaluation succeeds and the node is still open. A failed evaluation or non-string result reports a startup error without creating a watcher. Failures thrown while starting the watcher use the same error route. A blank string retains the legacy meaning `.`—the Node-RED process's working directory—so configure an explicit folder to avoid watching an unintended location.

**Saved-flow compatibility:** Existing field names, type defaults and value fallbacks are retained. In particular, directory-action still falls back to `msg.payload` when its saved `property` is missing or empty, rather than adopting the editor's `msg.file.content` default.

An active field with an unoffered type now fails before its values are evaluated or filesystem work starts. This can reject hand-edited or imported flows that previously used an unoffered type. Static paths bypassed by **Load from msg.file** remain ignored; configured output routing remains active for create, delete and list. A blank ignore pattern is unused, so its type is not checked. Unsupported value-type tags report `INVALID_CONFIGURATION`; unsupported output-type tags retain the uncoded `Unsupported target property type: ...` error.

This early check validates the **type tag**, not every path or context operation. A supported output type can still fail when its property is written, after a directory mutation has already completed; it does not add rollback or atomicity.

### Outputs and compatibility

Common metadata contains `filetype`, normalized `path`, `dir`, `base`, `name`, and `ext`.

- **Create/delete:** merges directory metadata into `msg.file` and writes boolean `true` into the configured output property on success. Selecting an overlapping output property can overwrite metadata; choose the property deliberately.
- **List:** writes a whole metadata object with `contents: string[]` to the configured output property. Entries are immediate child names, not Azure-style metadata objects; do not rely on listing order. There is no separate assignment of directory metadata to `msg.file` unless the selected output path writes there.
- **Output defaults:** newly configured editor nodes default to `msg.file.content`. The local runtime falls back to `msg.payload` when `property` is missing or empty in an imported/programmatically constructed configuration. Explicit saved output settings are preserved.
- **Copy/move:** merges `action`, `source`, `destination` and destination path metadata into `msg.file`. Same normalized source/destination forwards the original message unchanged without checking whether the source exists.
- **Watch:** creates a new message and writes the event object to the configured target, normally `msg.file`. `source` is the watched root, `path` is the changed entry, `action` is `add`, `change`, or `delete`, and `filetype` is `file` or `directory`. Deletion events have `stats: null`; other events may contain native stats. The field is `source`, not `watchdir`.

With **Output To: msg.payload**, a list result has this shape:

```js
msg.payload = {
    filetype: 'directory',
    path: '/data/archive',
    dir: '/data',
    base: 'archive',
    name: 'archive',
    ext: '',
    contents: ['report.txt', '2026'],
};
```

For compatibility, directory-transfer's same-path no-op precedes action validation. directory-action deletion also removes a plain file if the path points to one; it is not a directory-only safety boundary.

Shallow metadata merges preserve custom fields and may retain earlier results. Do not infer that every retained field was recomputed. Watch events are best-effort notifications, not a durable event log; they do not promise every intermediate write or the same timing as Azure polling.

### Errors and operational boundaries

Input errors use Node-RED's error/Catch mechanism and do not produce normal success output. Watch errors have no triggering input message. Native filesystem errors retain their codes; missing paths/actions and unsupported actions have explicit validation codes, while other evaluation errors may remain uncoded. Newly coded validation errors keep their previous status text. Existing status text is a separate Status-node output contract.

| Condition                                                          | Current result                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing/invalid path, missing action or unsupported action         | `DIRECTORY_PATH_MISSING`, `SOURCE_PATH_MISSING`, `DESTINATION_PATH_MISSING`, `ACTION_MISSING` or `INVALID_ACTION`, as applicable; unknown transfer actions error before parent creation, except the legacy same-path no-op |
| List of a missing directory                                        | Native error, normally `ENOENT`                                                                                                                                                                                            |
| Create nested path without required parents and recursive disabled | Native filesystem error                                                                                                                                                                                                    |
| Delete missing path                                                | Normally succeeds because removal uses `force: true`                                                                                                                                                                       |
| Delete an empty directory with recursive disabled                  | Success; the directory is removed                                                                                                                                                                                          |
| Delete a nonempty directory with recursive disabled                | Native not-empty error, normally `ENOTEMPTY`; descendants are not removed                                                                                                                                                  |
| Unsupported active input-value type                                | `INVALID_CONFIGURATION`; no filesystem operation starts                                                                                                                                                                    |
| Unsupported active output type                                     | Uncoded `Unsupported target property type: ...` error before filesystem work; an invalid watch target prevents watcher startup                                                                                             |
| Watch-source evaluation fails or returns a non-string              | One startup error; no watcher starts; non-string normalization retains `ERR_INVALID_ARG_TYPE`                                                                                                                              |
| Invalid watcher ignore pattern                                     | One SyntaxError reported at startup; no watcher starts                                                                                                                                                                     |
| Copy directory without recursive enabled                           | Native filesystem error                                                                                                                                                                                                    |
| Permission failure                                                 | Native error such as `EACCES` or `EPERM`                                                                                                                                                                                   |
| Configured output/context write fails                              | Error; create/delete may already have completed                                                                                                                                                                            |

Paths use host filesystem rules, including absolute/relative paths and dot segments. Without a **Base directory** they are **not sandboxed**: with **Load from msg.file**, or a path typed `msg` or JSONata, the message can create, list, copy, move and recursively delete any directory the runtime account can access, including the Node-RED user directory with `flows_cred.json`. Set **Base directory** whenever paths come from untrusted data. Inside the base directory, a symlink that leads out of it is refused; a race in which someone replaces a checked directory with a symlink between the check and the operation is not prevented, so do not give untrusted parties write access to the base directory itself.

| Condition                                              | Result                                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| Path outside the **Base directory** (also via symlink) | `PATH_OUTSIDE_BASE`; nothing is touched                                                     |
| **Base directory** missing or unreadable               | `BASE_DIR_INVALID`                                                                          |
| Delete or move of a protected directory                | `PROTECTED_PATH`: root, home, working directory, Node-RED user directory or a parent of one |
| More entries than **Max entries**                      | `TOO_MANY_ENTRIES`; nothing is listed, deleted or copied                                    |
| Windows UNC / device path                              | `UNC_PATH_NOT_ALLOWED` / `DEVICE_PATH_NOT_ALLOWED`                                          |

Directory copies/deletes and cross-device moves can partially complete. Move can fall back to recursive copy followed by source deletion. Failures do not roll back the destination or restore deleted entries. Avoid concurrent mutations of the same tree and inspect partial results before retrying.

### Shutdown

If directory-action or directory-transfer closes while resolving configured paths, it starts no filesystem operation after those reads settle. In-flight input continuations then finish quietly, without a new output message, status update or error report. Directory-action also suppresses late output-write results and errors. Pending property/context operations are not cancelled; an already-started output write may still change its target.

Directory operations use asynchronous filesystem calls, so a large tree no longer blocks other flows and the editor. After close, no further step starts: a list stops reading, a counted delete or copy does not start, and a cross-device move does not remove its source once its copy finished. A single `cp` or `rm` already running is not interrupted, and its effects are not rolled back.

If directory-watch closes while its startup source evaluation is pending, the eventual success or failure starts no watcher and produces no late status, error or event. This does not cancel the context read itself, and close need not wait for that read when no watcher exists yet.

Directory-watch waits for Chokidar's close promise to settle; if it rejects, the node warns and completes close. Event output writes already in progress are not cancelled, but their late results or errors produce no further event output or status. Late file/error callbacks are ignored defensively; Chokidar's normal close path already removes its listeners. This does not promise durable delivery of events pending at shutdown.

## Security changes

Behavior changes from the 2026-11-04 security fixes, each with a migration hint:

- **Delete and move refuse protected directories** (filesystem/drive root, home, working directory `.`, Node-RED user directory and their parents) with `PROTECTED_PATH`. Migration: delete or move a subdirectory instead; there is no opt-out.
- **Max entries (default 100000)** limits list results and the trees of recursive delete and copy (`TOO_MANY_ENTRIES`, nothing changed). Migration: raise **Max entries**, or set `0` for no limit.
- **directory-watch no longer follows symlinks inside the watched folder** by default: a link to a file or directory is reported as one `file` entry with link stats, nothing below a linked directory is reported, and content changes behind a link are no longer reported. A watched folder that is itself a symlink is watched as before. Migration: enable **Follow symlinks** for trusted folders that rely on it.
- **Windows UNC paths are refused** by default (`UNC_PATH_NOT_ALLOWED`) and device paths always (`DEVICE_PATH_NOT_ALLOWED`). Migration: enable **Allow Windows network paths** on nodes that use `\\server\share`; use drive paths instead of `\\?\` paths.
- **Operations are asynchronous.** Results and errors are unchanged, but the event loop keeps running during them. Migration: none; flows that relied on two messages being processed strictly one after another should serialize them.
- **List results are sorted in JavaScript string order** (before: the platform order, byte-wise on POSIX). Migration: none; do not rely on the order.
- **The unused chokidar `useFsEvents` option was removed** and polling became configurable (**Use polling**, **Poll interval**), with the old behavior as the default. Migration: none.
- **New optional Base directory** keeps all paths inside one folder. Migration: none; empty keeps the old behavior. Set it on every node that receives paths from untrusted data.

## Status Indicators

The nodes display runtime status in the Node-RED editor:

- green dot — operation or event completed
- grey ring — watcher is listening
- red dot — error or invalid configuration

## Visual testing

[Playwright visual tests](test/visual/README.md) cover every example and the worker/configuration editor settings. Use `npm run test:visual:install`, then `npm run test:visual:update` to create and review baselines; `npm run test:visual` compares them and `npm run test:visual:ui` opens the interactive runner. These tests use an isolated editor and never deploy the flows. Tests are available in the source checkout, not the published npm package.

## Notes

- Paths are normalized using Node.js path handling; with a **Base directory** they are resolved against it.
- Directory copy uses recursive copy.
- Directory move falls back to copy-and-delete when moving across devices.
- Directory watch uses `chokidar`.
