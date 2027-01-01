# OMOS queues

An unofficial [OpenChamber](https://github.com/openchamber/openchamber) extension for editing model fallback queues in a global [oh-my-opencode-slim](https://github.com/alvinunreal/oh-my-opencode-slim) configuration.

Licensed under the [MIT License](LICENSE).

- Pick a model from search, OpenChamber's native model picker (when supported without custom OpenCode CLI overrides), a typed `provider/model` ID, or a favorite. Set per-position variants and reorder positions manually.
- Check global configuration readiness, preset count, active preset status, and pending stored drafts directly from OpenChamber's Work Status panel without loading an extension frame.
- Copy, paste or reset one queue without changing the saved file. Export editable queues as portable JSON (`omos-queues-export` v1) to copy and import onto another instance, or recover a stored draft as a copy.
- Guard unsaved edits on exit with an in-page Close/Leave check (Keep draft or Discard), eager draft flushing, and a non-blocking reopen notice when a stored draft matches the loaded file.
- Review the diff before saving. A confirmed save checks for concurrent changes and retains a backup next to the file.
- Stage a first Orchestrator default in a supported existing preset or edit [selections and overrides for installed marketplace agents](docs/MARKETPLACE-CONTRACT.md).

![Dark desktop queue editor showing model positions with variant and reorder controls.](docs/screenshots/queue-editor-desktop.png)

*Queue editor on desktop · Dark mode.* See the [desktop and phone screenshots](docs/SCREENSHOTS.md) or [watch two short feature demos](docs/SCREENSHOTS.md#feature-demos).

## Build and install

You need OpenChamber 2.7.1 or later with local extension services allowed, OpenCode, and an existing global OMOS JSONC or JSON file. Build with Node 22.22.1 and Bun 1.3.14. Run OpenChamber itself with a Node version it supports.

1. Clone this repository or download its source, then run this in the source directory:

   ```sh
   bun run build:zip
   ```

   This installs pinned dependencies, builds the extension, and packages the ZIP locally.
2. In OpenChamber, open **Settings → Extensions → Add extension**. Use **Browse ZIP archive** to upload `dist/omos-queues-<version>.zip`.
3. If you trust the code, choose **Allow and enable** for the local service. Then open **OMOS queues**.

[Watch the ZIP upload and first launch](docs/SCREENSHOTS.md#install-the-zip). This repository provides source only; you can't install `main` directly as a Git extension.

Open **OMOS queues → Settings** (or **Settings → Extensions → OMOS queues** on OpenChamber builds supporting native extension settings) to confirm the global config path, OpenCode executable, and whether to prefer OpenChamber's native model picker. If model enumeration needs a particular server working directory or OpenCode configuration directory, set those explicitly. A global preset default is not necessarily the effective model of a running session; project configuration can override it.

**Trust boundary:** the service runs with the connected OpenChamber server user's permissions. It is not a sandbox. Its settings choose which server files to read or edit and which executable to run with the `models` argument. Only enable it where everyone who can operate it is trusted with that access. Files, favorites and drafts are scoped to that server instance.

## Editing and saving

Search, Copy, Paste, Reset and **JSON** (Export / Import) operate on the draft. Export copies editable model queues only (no prompts, MCPs, permissions, local paths or secrets); Import validates and previews matching updates before staging them. **Close** (desktop) and **Leave** (mobile when edits or a leftover stored draft are pending) confirm whether to keep or discard unsaved drafts before exiting, and reopening highlights matching stored drafts without auto-merging them. **Review changes** opens the diff across the extension viewport. **Confirm and save** applies only the reviewed edits. Comments inside replaced values can be removed and are shown in the diff; unrelated file content stays intact. If a save outcome is unknown, check the file through the editor before trying again. A successful save does not reload OpenCode.

Favorites are local to the extension on the connected instance. You can optionally preview a read-only import from your OpenChamber profile; refreshing that preview does not replace stars. Marketplace configuration is likewise optional and does not install agents.

## My extensions

- [Agent Task Timeline](https://github.com/mv2sa/openchamber-agent-task-timeline) shows which agents your chat called and when.
- [Codex reset forecast](https://github.com/mv2sa/openchamber-codex-reset-forecast) shows the odds of a global usage limit reset in the next 24 and 48 hours.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for running checks and writing a useful issue or pull request. The [technical contract](CONTRACT.md) describes the write boundaries. Browser emulation is not a physical-device test.
Run `bun run check` after installing the pinned dependencies to run the local build, tests, and package checks.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled dependency notices.
