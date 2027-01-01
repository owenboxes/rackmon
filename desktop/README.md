# Windows desktop experiment

Approved dependency exception, 2026-12-31: only Electron and electron-builder,
exact npm versions, local to this directory. No global installation.

Electron 45.8.3 (MIT): maintained upstream; npm metadata modified 2026-12-30.
Needed for an actual sandboxed Chromium window and a single-instance lock.
Rejected: browser-only (no desktop lifecycle), Tauri (Rust and MSVC prerequisites
unavailable here, still requires a Node sidecar for node-pty).

electron-builder 26.18.0 (MIT): maintained upstream; npm metadata modified
2026-12-18. Needed for an unsigned NSIS per-user installer and unpacked package.
Rejected: hand-maintained NSIS script (more packaging logic), MSI (per-user
configuration and toolchain overhead). Transitive dependencies are build tools;
they are not shipped in the runtime payload.

The backend uses a separate bundled stock Node executable, not Electron's ABI.
This preserves node-pty's stock Node prebuild and the meaning of process.execPath
in backend child processes. A Windows Job Object contains the backend tree.
The installer was run and removed once on the development PC (docs/FEASIBILITY.md E-30).
No publishing, signing or updater.

Sources: https://www.electronjs.org/docs/latest/tutorial/process-model,
https://www.electronjs.org/docs/latest/glossary/,
https://v2.tauri.app/start/prerequisites/,
https://v2.tauri.app/develop/sidecar/,
https://www.electron.build/nsis/.

## macOS (0.5.0, not yet tried on a Mac)

On an Apple chip or Intel Mac with the official Node from nodejs.org (a Homebrew node is refused, it needs other
libraries): `npm ci` here and at the root, then `npm run package` and `npm run inspect`. Each builds for the Mac's own
chip only: `release/RackMon-<version>-mac-<arch>.dmg` and `.zip`. Without `CSC_LINK` or `CSC_NAME` the app is signed
ad-hoc, and another Mac has to allow it in System Settings the first time. Notarization is not set up.

- Guard: `mac-guard.ts` does what `job-guard.cs` does. It remembers the backend's tree from `ps` (parent and process
  group, once a second) and stops it when the app is gone, the backend ends or the guard is told to stop. Not covered:
  a process that leaves its parent and its group between two looks, and a guard killed by force (the backend then
  closes itself, because its input ends).
- Updates: a Mac is only told of a new version and sent to the releases page. It reads `latest-mac.yml`, never
  `latest.yml`, so a release needs both platforms' files.
- Pictures: `npm run icon -- mac` draws `assets/icon-mac.png` and the menu bar templates from the two svg files.
- `.github/workflows/macos.yml` builds and tries the app on both chips (by hand, or a push to `mac-test`).
  `tests/mac-smoke.ts` kills the built app and checks that nothing it started is left.

Sources: https://keith.github.io/xcode-man-pages/ps.1.html, .../codesign.1.html, .../ditto.1.html,
.../otool-classic.1.html, https://www.electronjs.org/docs/latest/api/app, .../api/dock, .../api/tray,
.../api/structures/base-window-options, .../tutorial/menus, Electron 45.8.3 `electron.d.ts` (platform of each window call),
electron-builder 26.18.0 `out/mac/MacTargetHelper.js` (ad-hoc signing), electron-updater 6.8.11
`out/providers/Provider.js` (`latest-mac`), https://nodejs.org/api/process.html and Node's
`src/node_process_object.cc` (`process.ppid` is read on each access), GitHub Actions runner and workflow docs.
