# Directory examples

Import one JSON flow through **Menu → Import → Examples → @faigle/node-red-contrib-directory**, deploy and follow its numbered Inject buttons. Debug nodes show operation results or watch events.

| Folder               | Coverage                                                              |
| -------------------- | --------------------------------------------------------------------- |
| `directory-action`   | Create/list/delete, dynamic actions, message Source and custom Target |
| `directory-transfer` | Copy, move and dynamic paths with fixture setup                       |
| `directory-watch`    | File events and directory events, including custom event Target       |

All paths are under `./node-red-examples/directory`, relative to Node-RED's working directory. Use disposable data only. Examples with file helpers require `@faigle/node-red-contrib-file`: `file-write` creates files and `file-transfer` with Action Delete removes them. There is no `file-delete` node. Each export contains aligned nodes and explicit result destinations, without a flow tab. Select the existing destination tab when importing.

## Watchers

Create the documented watched directory **before deploying the watcher**. Alternatively run the setup Inject, disable and deploy the watcher, then enable and deploy it again. Wait for `Listening...` and leave at least two seconds between event buttons. The watcher starts on deploy without an input message, so its Source supports context, string, JSONata and environment values, not `msg`.

Disable/delete the watcher before removing its root. Remove only the dedicated example directories afterward. `03 Watch directories` uses Depth 1 to demonstrate additions/deletions of `nested/sample.txt`. Tests exercise all nine flows using temporary filesystem operations and watcher events; the external file-package helpers are represented by bounded test facades, not imports from a sibling checkout. Published relative paths remain unchanged.
