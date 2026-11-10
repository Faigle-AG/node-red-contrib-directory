# @faigle/node-red-contrib-directory

Node-RED nodes that create, list, delete, copy, move and watch directories on the local filesystem.

## Install

In your Node-RED user directory (usually `~/.node-red`), then restart Node-RED:

```sh
npm install @faigle/node-red-contrib-directory
```

Requires Node-RED 4.x or 5.x on Node.js 20, 22 or 24. The nodes appear in the **storage** category.

## Nodes

Errors of the input nodes go to Catch nodes as `msg.error` (with `msg.error.code` when known), and
no message is sent. A typed field set to a type the editor does not offer fails before anything is
touched (`INVALID_CONFIGURATION` for path and active output fields).

### Optional results and migration

The **Output** fieldset selects a `msg`, `flow` or `global` destination. Enter `file`, not
`msg.file`, for a message property. Blank, whitespace-only or absent targets disable result writes,
not filesystem operations or forwarding. New-node suggestions are not runtime fallbacks. Results
merge only with an existing object at the selected destination; no extra `msg.file` write occurs.

For existing flows, explicitly select `file` to keep the previous metadata location. directory-action
retains `property/propertyType`; directory-transfer and directory-watch use `target/targetType`.
Create and delete now return complete objects with `success`, not standalone booleans. Update
consumers of `file.content` or boolean results accordingly. A watcher without a target still emits
an empty trigger message for each matching event (Node-RED may add `_msgid`).

### directory-action

Creates, deletes or lists one directory. A delete of a missing path succeeds; a delete of a plain
file removes the file. A list returns the immediate child names, sorted, one level deep.

**Input:** any message triggers the action. With **Load configuration from msg.file**, the request
is `msg.file = { action, path, recursive }`; `action` is `create`, `delete` or `list`, and an omitted
`recursive` means off.

**Output:**

- Every action writes `action`, `success: true` and directory metadata (`filetype: 'directory'`,
  `path`, `dir`, `base`, `name`, `ext`) only to the optional **Target**.
- List also includes `contents`, an array of names.

| Option                           | Default       | Description                                                                 |
| -------------------------------- | ------------- | --------------------------------------------------------------------------- |
| Load configuration from msg.file | off           | Ignore the options below except Target and Advanced; read `msg.file`.       |
| Action                           | List Contents | Create, Delete or List Contents.                                            |
| Source path                      | empty (`str`) | Directory path: `msg`, `flow`, `global`, `str`, `jsonata` or `env`.         |
| Recursive                        | on            | Create: create missing parents. Delete: remove the contents too.            |
| Target                           | `msg.file`    | Optional complete result (`msg`, `flow`, `global`); empty disables writing. |

Error codes: `DIRECTORY_PATH_MISSING`, `ACTION_MISSING`, `INVALID_ACTION`, and native codes such as
`ENOENT` (list of a missing directory) or `ENOTEMPTY` (non-recursive delete of a non-empty one).

**Advanced** (also applies with Load configuration from msg.file; msg cannot change it):

| Option                      | Default  | Description                                                                                                                                                           |
| --------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base directory              | empty    | Relative paths resolve against it, and every path must stay inside it, also after symlinks are resolved (`PATH_OUTSIDE_BASE`; `BASE_DIR_INVALID` when it is missing). |
| Max entries                 | `100000` | A list, or the tree of a recursive delete, with more entries fails with `TOO_MANY_ENTRIES` before anything changes. `0` means no limit.                               |
| Allow Windows network paths | off      | Windows only: UNC paths (`\\server\share`) fail with `UNC_PATH_NOT_ALLOWED` unless enabled. Device paths (`\\?\`, `\\.\`, `NUL`, `COM1`, …) always fail.              |

### directory-transfer

Copies or moves (renames) one directory. A move across devices falls back to copy and delete. When
source and destination are the same path, the message is forwarded with any configured operation
result; no directory is copied or moved.

**Input:** any message triggers the transfer. With **Load configuration from msg.file**, the
request is `msg.file = { action, source, destination, recursive }`; `action` is `copy` or `move`,
and an omitted `recursive` means off.

**Output:** the optional **Target** receives `filetype`, `action`, `success: true`, `source`,
`destination`, and the metadata of
the destination (`path`, `dir`, `base`, `name`, `ext`).

| Option                           | Default       | Description                                                                           |
| -------------------------------- | ------------- | ------------------------------------------------------------------------------------- |
| Load configuration from msg.file | off           | Ignore the options below except Advanced; read `msg.file`.                            |
| Action                           | Move / Rename | Move / Rename or Copy.                                                                |
| Source path, Destination path    | empty (`str`) | `msg`, `flow`, `global`, `str`, `jsonata` or `env`.                                   |
| Recursive                        | on            | Create missing destination parents and copy directory trees (otherwise a copy fails). |

Error codes: `ACTION_MISSING`, `SOURCE_PATH_MISSING`, `DESTINATION_PATH_MISSING`, `INVALID_ACTION`,
and native codes such as `ENOENT`, `ERR_FS_EISDIR` (copy without Recursive) or `ERR_FS_CP_EINVAL`
(copy into itself).

**Advanced:** the same options as directory-action. Both paths must stay inside the base directory;
Max entries counts the source tree of a recursive copy, also of the copy step of a cross-device move.

### directory-watch

Watches a directory and sends a message for each added, changed or deleted file or directory. It has
no input and starts on deploy.

**Output:** a new message with the event at **Target**: `action` (`add`, `change`, `delete`),
`filetype` (`file`, `directory`), `source` (the watched folder), `path`, `dir`, `base`, `name`,
`ext` and `stats` (`fs.Stats`, `null` for deletes). Errors (invalid pattern, failed source
evaluation, watcher errors) are reported with status `Error : …` and no message.

| Option                          | Default       | Description                                                                                                 |
| ------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------- |
| Source path                     | empty (`str`) | Evaluated once at deploy: `flow`, `global`, `str`, `jsonata` or `env`. Empty watches the working directory. |
| Events                          | Add           | Add, Change, Delete.                                                                                        |
| Types                           | Files         | Files, Directories. A new directory is reported before its files are written.                               |
| Ignore pattern                  | empty         | Regular expression matched against the base name.                                                           |
| Depth                           | `0`           | Subdirectory levels to watch; `0` is the folder itself.                                                     |
| Await write finish, Threshold   | on, `2000` ms | Report a file only when its size has been stable for Threshold.                                             |
| On start ignore files in folder | off           | Do not report the entries that exist at start.                                                              |
| Target                          | `msg.file`    | Where the event goes (`msg`, `flow`, `global`).                                                             |

**Advanced:**

| Option          | Default | Description                                                                                                                                           |
| --------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Follow symlinks | off     | Off: a symlink in the folder is reported as one `file` entry with the stats of the link (`stats.isSymbolicLink()`), and nothing behind it is watched. |
| Use polling     | on      | Polling also works on network shares and bind mounts. Turn it off on local disks to use native events.                                                |
| Poll interval   | `100`   | Milliseconds between polls (binary files at least 1000).                                                                                              |

## Security

- **Paths are not sandboxed by default.** With Load configuration from msg.file, or a path typed
  `msg` or `jsonata`, a message can create, list, copy, move and delete any directory the Node-RED
  account can access, including the user directory with `flows_cred.json`. Set **Base directory**
  whenever paths come from untrusted data, and do not give untrusted parties write access to the base
  directory itself: a directory swapped for a symlink between check and operation is not detected.
- Delete and move always refuse the filesystem root, the home directory, the working directory, the
  Node-RED user directory and every directory that contains one of them (`PROTECTED_PATH`), also
  through `..` and symlinks.
- With **Follow symlinks** and Depth 1 or more, anyone who can create a symlink in the watched folder
  can make directory-watch report and watch files outside it.
- Recursive copies, deletes and cross-device moves can stop half-way; nothing is rolled back.

### Upgrade notes

- Delete and move refuse protected directories (`PROTECTED_PATH`), with no opt-out.
- Max entries (default `100000`) limits lists and recursive deletes and copies; set `0` for no limit.
- directory-watch no longer follows symlinks inside the folder; enable **Follow symlinks** if needed.
- Windows UNC paths are refused unless **Allow Windows network paths** is set; device paths always.
- Operations are asynchronous: serialize messages that must run strictly one after another.
- List results are sorted in JavaScript string order.
- The unused chokidar option `useFsEvents` was removed; polling stays the default.
- New optional **Base directory**; empty keeps the old behavior.

## Examples

Import them with **Menu → Import → Examples → @faigle/node-red-contrib-directory**. They work under
`./node-red-examples/directory`; create a watched folder before deploying its watcher. See
[examples/README.md](examples/README.md).

- `directory-action/01 Static create-list-delete`: create, list and delete with static paths.
- `directory-action/02 Dynamic actions`: requests from `msg.file`.
- `directory-action/03 Custom output`: a message source and a custom Target.
- `directory-transfer/01 Static copy with setup`: copy a prepared tree.
- `directory-transfer/02 Static move with setup`: move a prepared tree.
- `directory-transfer/03 Dynamic copy-move`: copy and move from `msg.file`.
- `directory-watch/01 Watch files with custom output`: file events into a custom Target.
- `directory-watch/02 Watch directories`: directory add and delete events.
- `directory-watch/03 Watch directories`: file additions/deletions in a nested directory (Depth 1).

Examples with file helpers require `@faigle/node-red-contrib-file`. They use `file-write` and
`file-transfer` with Action Delete, not a `file-delete` node.

## License

MIT
