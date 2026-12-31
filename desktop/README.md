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
