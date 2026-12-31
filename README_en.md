[中文](README.md) | [English](README_en.md)

<div align="center">

<img src="art/icon.png" width="140" alt="NeoWarp Logo"/>

# NeoWarp

**A full-featured Scratch editor based on [TurboWarp Desktop](https://github.com/TurboWarp/desktop)**

While keeping TurboWarp's high-performance compiler and extension ecosystem, NeoWarp adds an AI programming assistant, multiplayer collaboration, mobile programming, multi-device handoff, a full suite of productivity tools, and a much more modern look.

![License](https://img.shields.io/badge/License-GPL--3.0-blue)
![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![Electron](https://img.shields.io/badge/Electron-41-47848F)
![Based on](https://img.shields.io/badge/Based%20on-TurboWarp%20Desktop-ff4c4c)

</div>

---

## Introduction

**NeoWarp** is an offline Scratch 3 editor built with Electron, based on [TurboWarp/desktop](https://github.com/TurboWarp/desktop).
It fully inherits TurboWarp's core capabilities — the JS / Wasm compiler, hundreds of extensions, the Addon system, the Packager, dark mode, and more — and builds on top of them with major enhancements for **AI-assisted creation**, **multiplayer collaboration**, **workflow**, and **visual experience**.

Great for:

- Users who need to write and run Scratch projects offline
- Creators who want AI assistance for writing and modifying block scripts
- Small teams and classrooms that need multi-device, multi-person co-creation
- Users who want to move projects between phone and desktop quickly, or try their work on a phone
- Users who want a more polished editor look and interaction

---

## Feature Overview

### AI Assistant (NeoWarp AI)

An AI programming assistant deeply integrated with the editor through a dedicated window:

- **51 built-in tools**: read the project structure, add / remove / modify block scripts, manage costumes / sounds / variables / lists, install and hot-load custom extensions, click the green flag, read the runtime state, take stage screenshots (including full screenshots with variable / list displays and the ask prompt box), reposition variable / list displays, set variable display modes (normal / large / slider), search the web, and more
- **Custom block DSL**: the AI describes block scripts as `opcode argument` text, which is validated against the editor's opcode schema before being applied — supporting incremental add, insert, replace a whole script, wrap existing blocks in a loop, input and dropdown modification, and deletion, so changes land on exactly the right blocks. A batch of operations is applied only after all of it passes validation, every change comes with a before / after view of the affected scripts, and new scripts are placed in free space on the workspace
- **Project snapshot**: before every turn the AI receives the current state of the whole project in the same DSL it uses to write blocks, with an id on every block that it can refer to; the snapshot has a size limit, and very large projects are summarized
- **One-click undo of AI changes**: every AI edit is journaled per unit (script, variable, sprite property, ...), so undo reverts only what the AI changed and keeps whatever you edited yourself afterwards
- **Multimodal support**: send stage screenshots (plain, or full screenshots with variable / list displays, sliders and the ask prompt box) so the model can "see" how the project runs; attach images and `.md` / `.txt` / `.pdf` / `.csv` files
- **Built-in web search**: aggregated from DuckDuckGo / Bing / Wikipedia
- **Add assets from URL**: add costumes and sprites directly from an image URL
- **Todo integration**: complex tasks are automatically broken into step cards whose progress updates in real time
- Multi-conversation management, reasoning display, streaming output, one-click "Apply" for JSON blocks, usage and context-composition statistics, and a thinking-effort slider

### NeoWarp SOLO

A "pure AI" workspace with no traditional editor UI:

- Give AI instructions directly on a `.sb3`, `.np1` or JavaScript extension project; a hidden editor in the background provides the VM and tool support
- A standalone stage popup with green flag / pause / stop controls, variable monitors (normal / large / slider), and the project's "ask and wait" prompt box
- Click Save to write the changes back to the original file, in the file's own format; before overwriting for the first time a `.bak` backup is kept next to it. Closing the window with unsaved changes asks for confirmation, and a project file that failed to load is never saved over
- JavaScript projects support partial edits: only the specified passage of code is replaced, and the syntax is checked before writing

### Collaboration

- **Host / Join**: one side opens a room (default port 8080, room password required); other devices join by address, or **automatically discover** rooms on the same LAN
- **Permission control**: the host configures guest permissions such as "add extensions / delete extensions / delete sprites"
- **Live chat**: a built-in iOS-style chat area, so you can communicate without leaving the editor
- **Real-time project sync**: changes from any participant sync to everyone instantly
- **Stable connection**: PBKDF2 challenge-response authentication (the password never leaves the machine and every handshake uses a single-use nonce), heartbeat detection, auth timeouts, and oversize-frame protection

> Collaboration runs over plain `ws://` on the local network, without transport encryption. Authentication keeps the password off the wire and makes captured handshakes non-replayable, but anyone who records a handshake can still brute-force weak passwords offline at PBKDF2 cost. Use a long random passphrase and only collaborate on trusted networks.

### Mobile Programming

- **Connect by QR code**: the AI assistant generates a QR code; scan it and your phone's browser gets **exactly the same** AI chat interface as the desktop
- **Desktop as the single source of truth**: conversations, streaming output and command execution on the phone sync to the desktop editor in real time — send block commands to your project without leaving the couch
- **Mobile preview**: the current project is served over LAN (default port 8601) as a standalone player; scan the code to try it on your phone

### Multi-device Handoff

- **Phone → desktop**: the Home "Multi-device" panel shows a QR code; NeoWarp mobile scans it to send a `.sb3` project or `.js` extension to the desktop. Once you approve, the file is saved to `Downloads/NeoWarp Handoff` and opened in the matching editor
- **Desktop → phone**: Editor "More → Handoff" (or the Extension Editor's "Handoff" button) saves the current project / extension first, then shows a QR code for the phone to download
- **QR code is the session**: only the QR code is shown, never a URL; the token is bound to the initiating device, expires after 10 minutes, dies when the panel closes, and cannot be taken over by another device
- **Approval both ways**: phone uploads require explicit desktop confirmation, and a declined device cannot retry for 60 seconds; the first download from each device also needs desktop approval
- **Large-file safe**: private LAN origins only; uploads / downloads resume after interruption, with optional SHA-256 verification — files that fail verification are never written to disk

### Home

The app's landing page and launcher:

- Quick actions: NeoWarp SOLO, new project / new extension, open file, image editor, host / join collaboration, multi-device handoff
- Recent projects list and a time-of-day greeting
- Customizable home logo, text and background image (in Desktop Settings)

### Extension Editor

A built-in IDE for extension developers:

- Multi-tab JavaScript editor based on **Monaco** (the VS Code kernel), with a NeoWarp extension template
- One-click "Add to Project" (injects into any open editor window) or save to the "My Extensions" library
- A dockable **AI panel** that can pop out, helping you write and debug TurboWarp extensions; a "Let AI edit code directly" switch and partial replacement apply edits automatically (Ctrl+Z to undo)
- **Blocks preview**: parses the block definitions from the extension's `getInfo()` and renders them with real block styling in the sidebar or a separate window, with one-click refresh after edits

### Image Editor

A standalone, Photoshop-style layered image editor: a menu bar, a tool options bar and a status bar, with 14 tools on the left (Move, Marquee, Lasso, Magic Wand, Crop, Eyedropper, Brush, Eraser, Paint Bucket, Gradient, Type, Shape, Zoom, Hand) and Color, Layers, History, Adjustments, Filters and Properties panels on the right.

- **Layers**: raster / shape / text / adjustment layers, 16 blend modes, opacity, visibility and locking, thumbnails, double-click to rename, plus new / duplicate / delete / rasterize / merge down / reorder
- **Adjustments & filters**: non-destructive adjustments (brightness / contrast / saturation / hue / blur / grayscale / sepia / invert) with presets, and destructive filters (Gaussian blur / sharpen / mosaic / noise / emboss / find edges / threshold / posterize / sepia / black & white)
- **Selections**: rectangular marquee, lasso and magic wand with add / subtract / inverse / feather and animated marching ants
- **Transform & image**: free transform (scale / rotate), image size, canvas size (9-point anchor), rotate 90°/180°, flip horizontal / vertical, crop to selection, flatten image
- **Color**: HSV picker with HEX / RGB inputs and swatches, foreground / background colors with quick swap
- **History**: named, step-based undo / redo you can jump to by clicking any step
- **Export to a Scratch project**: when a Scratch project is open, an "Export to Scratch Project" entry appears in the menu bar — pick a project and one of its sprites to import the image as a costume, or import it directly as a new sprite
- Open and export PNG / JPG / WebP — via the system file dialog on desktop and the File System Access API / download in the web build
- **AI image assistant**: edit the image directly in natural language with 19 built-in tools (add / delete / reorder / update layers, shapes & text, brush strokes, area erase / fill, color & filter adjustments, crop, undo / redo, flatten, and more), with streaming chat and tool calls; switch models right from the panel header, sharing the AI Assistant's model config

### Productivity Tool Windows

- **Todo List**: lightweight todos with OS notification reminders
- **Project Analysis**: a donut chart of block-category usage, complexity / code-quality / health scores, exportable as an image
- **Task Manager**: live system CPU / memory graphs plus a per-sprite CPU usage ranking
- **Detached Stage**: pop the stage out into its own window (2x scaling, input forwarded) for dual-screen demos and debugging
- **Data Preview**: preview `data:` URLs produced by running projects in a small popup window

### Editor Visuals & Personalization (deep customizations over upstream)

- **Adjustable block corner radius**, applied live at runtime; round extension checkboxes
- **Custom background images for the code area and the stage area**
- **Enhanced full-screen stage**: the menu bar stays available in full screen, and the green flag / pause / stop / exit-full-screen buttons stack vertically just outside the stage's top-left corner instead of covering it
- **"Unlimited canvas drawing"** option (removes the paint editor's canvas size limit)
- **Pinning** and right-click context menus in asset libraries
- **Add sprites / costumes from URL** (local paths supported, full-width punctuation auto-corrected, format detected by magic bytes)
- Paint editor enhancements: **smart alignment guides**, new shape tools (arrow, double arrow, heart, trapezoid, triangle), and an adjustable rounded-rectangle corner radius & curvature
- A full **"liquid glass" UI**: the Home, AI Assistant, Todo List, Task Manager and other windows use frosted-glass surfaces with transition animations

### AI Model Support

- Supports **OpenAI / Anthropic / Ollama / custom** API formats, with presets and brand detection for DeepSeek, Zhipu GLM, Kimi, Google Gemini, Qwen, Huawei Pangu, SenseNova, MiniMax, Tencent Hunyuan, NVIDIA, StepFun and more; the model picker groups by provider and shows brand marks
- API keys are stored only in the local `tw_config.json`; AI requests are proxied through the main process and never touch a third-party server
- The AI Assistant / SOLO / Extension Editor / Image Editor **share one model configuration**, managed centrally in Desktop Settings; the Image Editor can also switch models from its panel

### Compatibility & Ecosystem

- Everything from TurboWarp is preserved: the **JS / Wasm compiler**, dark mode, the **Addon system**, the **Packager** (bundled offline; packages projects to HTML / ZIP / EXE and more), and all official extensions
- Extension documentation, asset libraries and the packager are all **localized offline**
- **NeoWarp Expands local extension library**: custom extensions placed in the `Expands/` directory are served via the `nw-expands://` protocol and appear under the "NeoWarp" tab of the extension library (a Punycode conversion extension is included as an example)

### Desktop Integration

- Daily update check (GitHub Releases, can be disabled); the update dialog includes release notes
- **Discord Rich Presence**: show the current project name and session time in Discord
- Recent projects (one click to reopen from Home)
- Desktop Settings: light / dark / system theme, camera & microphone selection, hardware acceleration, background throttling, CORS bypass, spellchecker, and more

---

## File Formats

Natively opens / associates with the following formats:

| Extension | Description |
| --- | --- |
| `.np1` | NeoWarp Project (uncompressed, **default save format**) |
| `.npnp` | NeoWarp Encrypted Project (AES-256-GCM + PBKDF2 password encryption) |
| `.viewsb3` | NeoWarp View-only Project (encrypted, view-only, for sharing and showcase) |
| `.sb3` | Scratch 3 Project |
| `.js` | NeoWarp Extension (opened by the Extension Editor) |

---

## Architecture & Security

- The editor, Home, AI Assistant, Collaboration, SOLO and **20+ other windows** are all loaded through `tw-*` custom protocols, decoupled from the main process; the local asset library (`tw-library`) and extension gallery (`tw-extensions`) are bundled Brotli-compressed and work offline
- The **Electron sandbox** is enabled process-wide, webviews are disabled, and sensitive permissions (clipboard / notifications, etc.) are approved per window
- AI requests are proxied through the main process (`tw-ai-proxy`, bypassing CORS); keys never leave the machine
- The handoff server (`handoff-server.js`) starts on demand on a random port and only accepts private-network origins; tokens are compared in constant time, expire after 10 minutes, and both authentication and handoff requests are rate-limited

---

## Download & Installation

Please visit the project's [Releases](https://github.com/NeoWarpEditor/NeoWarp/releases) page to download the package matching your system:

| Platform | Package |
| --- | --- |
| **Windows** | `NeoWarp-Setup-x.y.z-x64.exe` (NSIS installer) / `NeoWarp Portable x.y.z x64.exe` (portable, unzip and run) |
| **macOS** | `NeoWarp-Setup-x.y.z.dmg` (Universal, dark mode supported) |
| **Linux** | `NeoWarp-linux-x64-x.y.z.deb` / `.AppImage` / `.tar.gz` |

> Since this project is a personal secondary-development work, its release channels and signing policy may differ from upstream TurboWarp — please refer to the actual published Releases.

---

## Mobile Versions

NeoWarp's mobile clients:

- **NeoWarp for Android**: [NeoWarpEditor/NeoWarp-for-Android](https://github.com/NeoWarpEditor/NeoWarp-for-Android)
- **NeoWarp for HarmonyOS**: [NeoWarpEditor/NeoWarp-for-HarmonyOS](https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS)

---

## Building from Source

```bash
git clone --recursive https://github.com/NeoWarpEditor/NeoWarp.git
cd NeoWarp
npm install              # Install dependencies (runs patch-package automatically)
npm run fetch            # Download asset libraries, the packager and extension resources
npm run webpack:compile  # Compile the renderer (use webpack:watch during development)
npm run electron:start   # Start the editor
npm run electron:build   # Package installers
```

> Node.js and npm are required. `docs/screenshots` is a git submodule — if you cloned without `--recursive`, run `git submodule update --init` afterwards.

AI assistant toolchain scripts:

| Command | Description |
| --- | --- |
| `npm run ai:schema` | Generate the block opcode schema from scratch-blocks and write it into the editor |
| `npm run ai:prompt` | Build and write the AI system prompt |
| `npm run ai:check` | Verify the schema and system prompt are up to date |
| `npm run ai:test` | Run the regression tests for the DSL, block operations, project context, runtime feedback, tool-call ordering, data tools and stream retry |

---

## Project Structure

```
├── src-main/              # Electron main process: windows, protocols, collaboration / handoff servers, phone sync, AI model configs
│   └── windows/           # 20+ window types (editor, home, SOLO, AI assistant, collaboration, extension editor…)
├── src-preload/           # contextBridge preload scripts for each window
├── src-renderer/          # Pages for each window (HTML / CSS / JS)
├── src-renderer-webpack/  # Embedded scratch-gui editor source (incl. the AI tool executor desktop-hoc.jsx)
├── patches/               # patch-package patches (scratch-gui / scratch-vm / scratch-blocks / scratch-paint)
├── Expands/               # NeoWarp local extension library (served via nw-expands://)
├── scripts/               # Build, asset download and AI DSL toolchain scripts
├── docs/                  # Website, privacy policy, mobile handoff protocol and other docs
└── release-automation/    # Multi-platform packaging and release automation
```

---

## Acknowledgments

- [TurboWarp / desktop](https://github.com/TurboWarp/desktop) — provides most of the base capabilities of this project
- [TurboWarp / scratch-gui](https://github.com/TurboWarp/scratch-gui) — the editor interface
- [TurboWarp / extensions](https://github.com/TurboWarp/extensions) — the extension ecosystem
- [Scratch Team](https://scratch.mit.edu) — created Scratch
- [Electron](https://www.electronjs.org/) / [React](https://react.dev/) / [Webpack](https://webpack.js.org/) / [Monaco Editor](https://microsoft.github.io/monaco-editor/) and other open source projects

---

## License

This project is released under the **GNU General Public License v3.0** — see the [LICENSE](./LICENSE) file for details.

---

## Contact

- Author: Shiyuan
- GitHub: [NeoWarpEditor/NeoWarp](https://github.com/NeoWarpEditor/NeoWarp)
- Website: [np.sy1.top](https://np.sy1.top)
- QQ Group: **517453896**

> If you find a bug or have a feature suggestion, feel free to open an Issue or Pull Request, or join the QQ group to talk to the author directly.
