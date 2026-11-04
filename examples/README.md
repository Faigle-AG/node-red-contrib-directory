# Directory examples

Import one JSON flow through **Menu → Import → Examples → @faigle/node-red-contrib-directory**, deploy and follow its numbered Inject buttons. Debug nodes show operation results or watch events.

| Folder               | Coverage                                                              |
| -------------------- | --------------------------------------------------------------------- |
| `directory-action`   | Create/list/delete, dynamic actions, message Source and custom Target |
| `directory-transfer` | Copy, move and dynamic paths with fixture setup                       |
| `directory-watch`    | File events and directory events, including custom event Target       |

All paths are under `./node-red-examples/directory`, relative to Node-RED's working directory. Use disposable data only. No extra contrib package is needed; file-event demos use the core file node.

## Watchers

Create the documented watched directory **before deploying the watcher**. Alternatively run the setup Inject, disable and deploy the watcher, then enable and deploy it again. Wait for `Listening...` and leave at least two seconds between event buttons. The watcher starts on deploy without an input message, so its Source supports context, string, JSONata and environment values, not `msg`.

Disable/delete the watcher before removing its root. Remove only the dedicated example directories afterward. Tests exercise all eight flows with real temporary filesystem operations and watch events; they do not modify the published relative paths.
