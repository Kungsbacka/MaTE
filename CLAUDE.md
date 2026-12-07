# MaTE — notes for Claude

Orientation for working in this repo without re-reading the whole tree. Keep it
current: when a fact here changes, update the line. User-facing material (install,
usage, build commands, releasing) is in [README.md](README.md).

## What it is

**MaTE** (Markdown Table Editor) is a spreadsheet-like editor for **Markdown tables**.
One core engine (TypeScript, vanilla DOM, **zero runtime dependencies**) has two shells:

1. **BookStack integration**: adds an "Edit Table" button and `Ctrl+Alt+T` to BookStack's
   Markdown editor (CodeMirror 5 or 6), edits in a modal, and writes the result back.
   It ships as one file, `dist/table-editor.js` (IIFE, CSS inlined), which is pasted into
   BookStack's Custom HTML Head.
2. **Tauri desktop app**: the same engine, full-window. Data goes in and out through the
   clipboard (Markdown, TSV, HTML).

"MaTE" is the user-facing name. Code identifiers keep the old names: the `mte-` CSS
prefix, the `MarkdownTableEditor` global, the `TableEditor` class, and the
`markdown-table-editor` package.

**Scope:** stay a Markdown table editor. Do not add a datagrid library or runtime
dependencies, because the single pasted bundle depends on having none.

## Commands and verification

| Command | Does |
| ------- | ---- |
| `npm run typecheck` | `tsc --noEmit` (strict) over core, bookstack, tauri frontend, demo, test. |
| `npm run build` | `bookstack/build.js` → `dist/table-editor.js` (minified). `build:watch` adds sourcemaps. |
| `npm run build:demo` | `demo/build.js` → `demo/dist/`. `npm run dev` also serves it. |
| `cargo tauri dev` / `build` (from `tauri/`) | Runs `tauri/frontend/build.js`, then the Rust app. Needs Rust + Tauri CLI. |

- **There is no test suite.** Verify with `npm run typecheck` plus both builds. CI
  (`.github/workflows/ci.yml`) runs `typecheck` and `build` only.
- To check pure logic quickly, bundle a small script with esbuild into the scratchpad and
  run it with node, for example
  `npx esbuild <script.ts> --bundle --platform=node --outfile=<out.js> && node <out.js>`.
- The UI can only be checked by hand in the demo (`.claude/launch.json` serves
  `demo/dist` on port 4173). Say so when a change has not been seen in a browser.
- Git: the only branch is `master`. `dist/` and `demo/dist/` are git-ignored build output.

## Repo layout

One root `package.json` and `tsconfig.json`. `bookstack`, `tauri` and `demo` import core
through relative `../../core/src/*.js` paths; the `.js` resolves to `.ts` through esbuild
and `moduleResolution: bundler`. There are no path aliases and no published package.

```text
core/src/        # the engine
core/src/styles/ # shared CSS: tokens.css, editor.css, confirm.css
bookstack/       # src/ (integration, BookStack-only CSS) + build.js (the main build)
tauri/frontend/  # desktop web shell (app.ts, main.ts, own CSS, build.js)
tauri/src-tauri/ # Rust shell, tauri.conf.json (window 800×600), capabilities, icons
demo/            # live demo for GitHub Pages: index.html, demo.ts, build.js
.github/workflows/ # ci.yml, release.yml, deploy-demo.yml
```

## Core engine (`core/src/`)

Layers, lowest first:

| Layer | Files | Role |
| ----- | ----- | ---- |
| Data | `data-model.ts` | `TableData`, pure ops (add/delete/move row and column, sort, normalize, clone, `tablesEqual`). No DOM. |
| Markdown I/O | `parser.ts`, `serializer.ts` | Markdown ↔ `TableData`. `parseTableAtCursor` finds the table at a line. Serializer does alignment and aligned/compact output. |
| Multi-format I/O | `table-parse.ts`, `table-serialize.ts` | Text ↔ `TableData` for Markdown, TSV/CSV, HTML; `parseAuto` detects the format. |
| Clipboard transport | `clipboard.ts` | Read/write `text/plain` and `text/html`. |
| Clipboard composition | `table-clipboard.ts` (whole table), `range-clipboard.ts` (cell ranges) | Transport + parse/serialize. |
| UI widgets | `grid-ui.ts`, `toolbar.ts`, `keyboard.ts`, `modal.ts`, `undo.ts` | Grid, toolbar, keyboard handler, modal frame, undo stack. |
| Contracts | `editor-contracts.ts` | `TableEditorActions` (callbacks) and `TableEditorState` (predicates) between widgets and engine. |
| Engine | `table-editor-core.ts` | **`TableEditorCore`**: owns grid, toolbar, undo, clipboard, keyboard and every row/column op. |
| Modal shell / public API | `index.ts` | **`TableEditor`** modal with Save/Cancel and unsaved-changes guard; `editTable()`, `createTable()`, re-exports. |
| Misc | `i18n.ts` (`t()`, English + Swedish), `css.d.ts` | |

Size signposts (lines): `grid-ui.ts` 1760 (rendering, selection, focus, cell mode, sort,
resize, in-cell keys) ≫ `table-editor-core.ts` 812 > `integration.ts` 447 >
`range-clipboard.ts` 378 > `toolbar.ts` 365 ≈ `modal.ts` 359 > `data-model.ts` 344.

### Key types and invariants

- `TableData = { columns: Column[]; headerRow: string[]; dataRows: string[][] }`.
  `Column = { alignment: 'left' | 'center' | 'right'; id: number }`.
- Create columns only with `newColumn()`, because it assigns the `id`. The id is not part
  of the Markdown. `tablesEqual` ignores it, and `hasChanges()` and undo dedup use
  `tablesEqual`, so never compare tables with `JSON.stringify`.
- **Row index convention:** `rowIndex 0` is the header and `1+` are data rows. Many
  functions take a *data-row* index (header excluded), so read the parameter doc. This is
  the most common source of off-by-one bugs.
- The header row cannot be moved. `deleteHeaderRow` promotes the first data row, and
  `insertHeaderRow` pushes the header down. At least 1 data row and 1 column always remain.
- `TableData` ops mutate in place (except `cloneTable`). The engine clones defensively.

### Column widths

Widths are fitted to the content once, when the grid is created. After that only the
**Fit columns** toolbar button (`TableEditorCore.fitColumns` → `GridUI.fitColumnWidths`),
double-clicking a column border (fits the column to its left), and dragging a column
border change them. The fit measures the text with canvas
`measureText`, using the computed fonts of a rendered header cell and data cell, plus the
input's CSS padding and `FIT_EXTRA_SPACE`. For this reason the grid container must be in
the document before `TableEditorCore.mount()`; otherwise the fit does nothing and every
column gets the default width. `GridUI` stores widths in a map keyed by
`Column.id`, so a width follows its column through insert, delete, move and undo/redo.
A new column gets `DEFAULT_COLUMN_WIDTH`. `replaceTable` (Paste table) copies the old ids
onto the new columns by position, so the widths stay. Widths are not undo steps, and Fit
columns does not fire `onContentResize`.

### Cell mode (select vs edit)

`GridUI._mode` (`CellMode`) says how the focused cell reads. The cell `<input>` has focus
in **both** modes; the mode decides which keys the grid takes and which it leaves to the
browser.

- **`select`**: the *cell* is the unit. Arrows move one cell, Ctrl+arrows jump like a
  spreadsheet, Home/End go along the row, Ctrl+Home/End to the corners, PageUp/PageDown
  by a screen. Shift with any of them grows a range. Ctrl+A selects all cells,
  Delete/Backspace empty the cell, Ctrl+C copies cells. The value stays fully selected so
  typing replaces it; CSS hides the caret and that selection.
- **`edit`**: the *text* is the unit. Left/Right and Home/End (any modifier) stay in the
  cell. Ctrl+A selects text, Delete/Backspace edit characters, Ctrl+C copies text.
  Up/Down and PageUp/PageDown always mean the cell and leave edit mode, because cells are
  single-line.

`_navigationTarget()` computes where each navigation key goes, and `_navigate()` applies
it. The cell input's handler and the container's handler both call them, so a key means
the same with one cell or a block selected. With a block selected, keys act from its
*anchor*, and Shift extends its moving corner.

Transitions: click, typing and F2 enter `edit`; arrows, Tab, Enter, F2 and any cell range
return to `select`. `focusCell(row, col, mode?)` defaults to `select`. `Escape` belongs to
the modal, so F2 is the way out of `edit` without moving.
`TableEditorCore.isEditingCellText()`, which gates Ctrl+C/X/V, is just this mode.

Rules that are easy to break:

- The mode class lives on the grid **container**, which survives re-renders. Never move
  it onto `.mte-grid`.
- When the window gets focus back, the browser refocuses the same input.
  `_handleCellFocus` treats focus on the last focused input as a *return* and changes
  nothing. If it reset to select mode, the whole text would be selected and the next key
  would replace a cell the user was editing. `focusContainer()` clears the "last focused
  input", so focus that returns after a header click counts as a new arrival.
- `_handleCellKeyDown` must leave `Alt+<arrow>` alone. That is the move row/column
  shortcut, and its handler reads the *focused cell* to decide what to move.
- `render()` rebuilds every input, so focus falls to `<body>` unless the caller restores
  it. Use `renderPreservingFocus()` or refocus explicitly, as `clearSelectionContents`
  does.

### Engine composition

Both shells **compose `TableEditorCore`**; they never duplicate editing logic.

- Toolbar (core): pill groups insert / move / delete / undo-redo / paste / fit columns →
  icon-only Aligned toggle → flex spacer → trailing slot for shell controls.
- `TableEditorCore` options: `onChange` (status/dirty), `onContentResize` (fired after
  clipboard ops; the modal resizes to fit), `keyboardTarget`, `alignedOutput`,
  `onAlignedChange`, `pasteTableResetsChanges`. Undo uses a 500 ms debounced push, and
  every toolbar op flushes it first so typing and the op stay two undo steps.
- `aligned` state lives on `TableEditorCore` (default from `shouldUseAlignedOutput`). It
  only affects Markdown padding and is independent of the desktop format select.
- Modal shell (`index.ts`): no footer. Save/Cancel and the status text go into the
  toolbar's trailing slot. `_sizeModalToContent` sets the modal width from the column
  widths, clamped to 790 px (keeps the toolbar on one row; also `min-width` in
  `bookstack/src/styles/modal.css`) up to `min(95vw, 1400)`.
- Desktop shell (`tauri/frontend/app.ts`, `TableApp`): injects a format `<select>` and a
  Copy button into the trailing slot. Loading data is the shared **Paste table** button.
  It sets `pasteTableResetsChanges`, so a whole-table paste becomes the new unchanged
  state; in the modal it counts as a change.

### CSS (layered, token-driven)

Structural rules read colors and fonts only through `var(--mte-*)`, so a shell reskins by
overriding tokens.

- `core/src/styles/tokens.css`: `.mte` defaults (light) and `.dark-theme`.
- `core/src/styles/editor.css`: grid, toolbar, cells, headers, selection, resize handle.
- `core/src/styles/confirm.css`: the "Discard changes?" dialog, used by both shells.
- `bookstack/src/styles/modal.css`: modal chrome and the BookStack launch button.
- `bookstack/src/styles/styles.css`: entry sheet (tokens + editor + confirm + modal) plus a
  BookStack reskin block. esbuild inlines the `@import`s into the bundle.
- `tauri/frontend/styles.css`: tokens + editor + confirm + desktop token overrides.
  `tauri/frontend/app.css`: full-window layout.

BookStack CSS is scoped under `.mte` and every class is `mte-*`. User-facing strings go
through `t(key)` in `i18n.ts` (add both `en` and `sv`).

## BookStack shell (`bookstack/`)

- `src/bookstack-entry.ts`: IIFE entry; calls `autoInit()` and imports the CSS.
- `src/integration.ts`, **`BookStackTableEditor`**: finds the CodeMirror instance in
  `getCodeMirrorInstance()`. Modern BookStack (CM6) exposes the live `EditorView` as
  `window.mdEditorView` ("Method 0"); the older DOM-walking methods are fallbacks. Adds the
  toolbar button and `Ctrl+Alt+T`, parses the table at the cursor, opens `TableEditor`,
  and writes back (`replaceLines` for edits, `insertAtCursor` for new tables).
  `autoInit()` retries through a `MutationObserver` for 10 s, because CodeMirror loads
  late. Dark mode is the `dark-mode` class on `<html>` or `<body>`.
- `src/codemirror-dom.d.ts`: DOM augmentation for CodeMirror internals.
- A broken CodeMirror detection still passes typecheck and build. It only shows on a live
  BookStack page (no button, "Timed out waiting for CodeMirror" in the console).

## Tauri shell (`tauri/`)

- `frontend/main.ts` mounts `TableApp` into `#app` with an empty 3×3 table.
- `frontend/app.ts`: full window; the core toolbar is the top bar; the footer shows a
  transient status.
  - **Close guard:** `installCloseGuard()` listens to `onCloseRequested` and shows
    `showConfirmDialog` when `core.hasChanges()`. It uses the injected `window.__TAURI__`
    global (`app.withGlobalTauri: true`, typed in `frontend/tauri-global.d.ts`) instead of
    `@tauri-apps/api`, to keep zero runtime deps. The window closes with `destroy()`, so
    the capability needs `core:window:allow-destroy`.
  - `blockReloadKeys()` cancels F5 / Ctrl+R in a capture-phase listener, because a reload
    loses the table. Tauri 2.11 cannot turn off WebView2's accelerator keys selectively.
- `frontend/build.js`: esbuild `main.ts` → `frontend/dist/` (IIFE, inline sourcemap, not
  minified), copies the CSS, writes `index.html`. Tauri runs it before dev and build.
- `frontend/build-chrome.js`: renders a static mock of the UI with a sample table.
- `src-tauri/`: `src/lib.rs` (`run()`, log plugin in debug), `src/main.rs`, `Cargo.toml`,
  `tauri.conf.json`, `capabilities/default.json`, icons.

## Versions and releases

A release is started by pushing a tag `vX.Y.Z`; `release.yml` builds `table-editor.js` and
the Windows installers into a **draft** release. Three files carry the version and must
match: `tauri/src-tauri/tauri.conf.json`, `tauri/src-tauri/Cargo.toml` (+ `Cargo.lock`),
and `package.json`. The full procedure is in the README.

## Tests (planned, none written)

When a suite is added, follow this plan:

- **Tooling:** Vitest, with happy-dom opted in per file (`// @vitest-environment happy-dom`).
  `@vitest/coverage-v8` for coverage; `fast-check` is optional for round-trip fuzzing. All
  dev-only; the bundle must stay dependency-free.
- **Check first:** Vite may not map the `.js` import specifiers to `.ts`. Prove it with
  one throwaway test; if it fails, set `resolve.extensions: ['.ts', '.js', '.json']` in
  `vitest.config.ts`, or add a small rewrite plugin.
- **Layout:** co-locate `core/src/<module>.test.ts`; shared fixtures in `test/fixtures/`;
  explicit `import { describe, it, expect } from 'vitest'` (no globals). Scripts: `test`,
  `test:watch`, `test:coverage`. Then add `npm run test` to `ci.yml`.
- **Priority:** (1) pure core: `data-model`, `parser`, `serializer`, `table-serialize`,
  `undo` (fake timers for the debounced push); (2) `table-parse` and the round-trip
  `parseTable(serialize(t))` == `t` for aligned and compact output; (3) `parseHtmlCells`
  (colspan/rowspan), clipboard with a mocked `navigator.clipboard`, `i18n`; (4) DOM
  contracts for toolbar, grid, keyboard, and one `TableEditorCore` integration test.
- **Known lossy edge:** the parser trims cell whitespace, so leading/trailing spaces in a
  cell do not survive a round-trip. Assert this explicitly.
- Test behaviour (model and serialized output), not private helpers or markup.
