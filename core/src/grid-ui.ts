/**
 * Grid UI Component
 *
 * Renders an editable HTML table from the data model and handles cell editing.
 */

import {
    getColumnCount,
    getRowCount,
    getCell,
    setCell,
    cycleColumnAlignment,
    cloneTable,
    sortByColumn,
    addRow,
    tablesEqual
} from './data-model.js';
import { t } from './i18n.js';

import type { Column, TableData } from './data-model.js';

interface GridOptions {
    onChange?: (table: TableData) => void;
    onCellFocus?: (row: number, col: number) => void;
    onColumnSelect?: (colIndex: number) => void;
    onRowSelect?: (rowIndex: number) => void;
    enableSorting?: boolean;
}

type SortState = 'none' | 'asc' | 'desc';

/**
 * Which unit the keyboard acts on in the focused cell.
 *
 * - `'select'` — the *cell* is the unit. No caret; arrows move between cells,
 *   Shift+arrows grow a cell range, Delete clears the cell, Ctrl+C copies cells.
 * - `'edit'` — the *text* is the unit. Caret visible; arrows move it,
 *   Shift+arrows select text, Delete removes characters, Ctrl+C copies text.
 *
 * The cell `<input>` holds focus in both modes — the mode decides which keys
 * this grid claims and which it leaves to the browser. Without it the two are
 * indistinguishable, both to the code (it used to guess from the input's text
 * selection) and to the user (they rendered identically).
 */
export type CellMode = 'select' | 'edit';

/** A cell position. Row 0 is the table's header row. */
type CellPos = { row: number; col: number; };

/** Keys that move between cells (or, in edit mode, partly within the text). */
function isNavigationKey(key: string): boolean {
    return key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight' ||
        key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown';
}

/** Ctrl+A (Cmd+A on macOS). */
function isSelectAllKey(e: KeyboardEvent): boolean {
    return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'a';
}

/** Wraps inner SVG paths in a 24×24 Lucide-style stroke frame. */
function strokeIcon(inner: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

/**
 * SVG icon for sorting (up/down arrows)
 */
const SORT_ICON = strokeIcon('<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>');

/**
 * Per-alignment icons; the column's align button reflects its current state.
 */
const ALIGN_ICONS: Record<'left' | 'center' | 'right', string> = {
    left: strokeIcon('<line x1="21" y1="6" x2="3" y2="6"/><line x1="15" y1="12" x2="3" y2="12"/><line x1="17" y1="18" x2="3" y2="18"/>'),
    center: strokeIcon('<line x1="21" y1="6" x2="3" y2="6"/><line x1="17" y1="12" x2="7" y2="12"/><line x1="19" y1="18" x2="5" y2="18"/>'),
    right: strokeIcon('<line x1="21" y1="6" x2="3" y2="6"/><line x1="21" y1="12" x2="9" y2="12"/><line x1="21" y1="18" x2="7" y2="18"/>')
};

/**
 * SVG icon for select all (corner cell)
 */
const TABLE_ICON = strokeIcon('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M12 3v18"/>');

/**
 * Gets sort icon (static, does not change based on state)
 */
function getSortIcon(): string {
    return SORT_ICON;
}

/**
 * Column letter helper (A, B, C, ... Z, AA, AB, ...)
 */
function getColumnLetter(index: number): string {
    let result = '';
    let n = index + 1;
    while (n > 0) {
        n--;
        result = String.fromCharCode(65 + (n % 26)) + result;
        n = Math.floor(n / 26);
    }
    return result;
}

/**
 * Gets the alignment icon for the column's current alignment.
 */
function getAlignmentIcon(alignment: 'left' | 'center' | 'right'): string {
    return ALIGN_ICONS[alignment] ?? ALIGN_ICONS.left;
}

/** Narrowest a column can be fitted or dragged to, in pixels. */
const MIN_COLUMN_WIDTH = 60;

/** Width of a column that has not been fitted or dragged, such as a newly inserted one. */
const DEFAULT_COLUMN_WIDTH = 100;

/** Widest a column can be fitted to, in pixels. Dragging can make it wider. */
const MAX_COLUMN_WIDTH = 350;

/**
 * Space a fitted column gets beyond the measured text and the cell input's own
 * padding (read from CSS): the cell border, room for the caret, and rounding.
 */
const FIT_EXTRA_SPACE = 4;

let measureContext: CanvasRenderingContext2D | null = null;

/** A shared 2D context, used only for `measureText`. */
function getMeasureContext(): CanvasRenderingContext2D | null {
    measureContext ??= document.createElement('canvas').getContext('2d');
    return measureContext;
}

/**
 * The element's font as a canvas `font` string. Built from the longhands because
 * the computed `font` shorthand is empty in some browsers.
 */
function canvasFont(style: CSSStyleDeclaration): string {
    return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

/** Distance from a scroll container's edge at which a drag-select starts scrolling it. */
const AUTOSCROLL_EDGE = 28;

/** Fastest a drag-select scrolls, in pixels per frame. */
const AUTOSCROLL_MAX_STEP = 24;

/**
 * How far to scroll one axis this frame, given where the pointer sits relative
 * to a scroll container's near/far edge. Zero while the pointer is comfortably
 * inside; ramps up to {@link AUTOSCROLL_MAX_STEP} as it reaches the edge and
 * stays there once it's past it, so holding the pointer outside the container
 * keeps scrolling at full speed.
 */
function autoScrollStep(pos: number, near: number, far: number): number {
    const speed = (overshoot: number) =>
        Math.ceil(Math.min(1, overshoot / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX_STEP);

    if (pos < near + AUTOSCROLL_EDGE) return -speed(near + AUTOSCROLL_EDGE - pos);
    if (pos > far - AUTOSCROLL_EDGE) return speed(pos - (far - AUTOSCROLL_EDGE));
    return 0;
}

/**
 * Finds which slot `pos` falls in, given `slots + 1` boundary offsets.
 * Positions before the first or after the last boundary clamp to the end slots,
 * which is what lets a drag past the edge of the table keep selecting.
 */
function slotAt(edges: number[], pos: number): number {
    for (let i = 0; i < edges.length - 1; i++) {
        if (pos < edges[i + 1]) return i;
    }
    return edges.length - 2;
}

/**
 * Whether an element scrolls in a given axis (both styled to and able to).
 */
function isScrollable(el: HTMLElement, style: CSSStyleDeclaration): boolean {
    const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
    return (scrolls(style.overflowY) && el.scrollHeight > el.clientHeight) ||
        (scrolls(style.overflowX) && el.scrollWidth > el.clientWidth);
}

/**
 * Grid UI class for rendering and managing the editable table.
 */
export class GridUI {
    container: HTMLElement;
    table: TableData;
    originalTable: TableData;
    options: GridOptions;

    gridElement: HTMLTableElement | null = null;
    focusedCell: { row: number; col: number; } | null = null;
    selectedColumns: Set<number> = new Set();
    selectedRows: Set<number> = new Set();
    /**
     * Active rectangular cell range, normalized so start <= end. Null when the
     * selection is rows/columns/all or just a single focused cell. Created by
     * drag, shift-click, or Shift+Arrow. Note: this never enables the toolbar
     * delete (which only acts on whole rows/columns) — it is cleared with the
     * Delete key like the other selections.
     */
    selectionRange: { startRow: number; startCol: number; endRow: number; endCol: number; } | null = null;
    allSelected: boolean = false;
    sortState: { column: number; direction: SortState; } | null = null;

    /** Whether the focused cell acts on its text or on the cell. See {@link CellMode}. */
    private _mode: CellMode = 'select';
    /**
     * Set by whatever moves focus into a cell, so {@link _handleCellFocus} knows
     * the mode was chosen deliberately. Focus arriving any other way — tabbing in
     * from the toolbar, say — lands in select mode.
     */
    private _modeChosen: boolean = false;
    /**
     * The cell input that last received focus, while focus has not gone anywhere
     * else in the grid since. See {@link _handleCellFocus}.
     */
    private _lastFocusedInput: HTMLInputElement | null = null;
    /** Last clicked column for shift-range selection */
    private _lastClickedColumn: number | null = null;
    /** Last clicked row for shift-range selection */
    private _lastClickedRow: number | null = null;
    /** Fixed corner of the cell range, for shift-click / Shift+Arrow extension. */
    private _rangeAnchor: { row: number; col: number; } | null = null;
    /** Moving corner of the cell range. */
    private _rangeFocus: { row: number; col: number; } | null = null;
    /** Cell recorded on mousedown, used as the anchor if a drag-select begins. */
    private _dragAnchor: { row: number; col: number; } | null = null;
    /** True once the pointer leaves the anchor cell during a drag-select. */
    private _dragging: boolean = false;
    /**
     * Latest pointer position (viewport coordinates) during a drag-select. The
     * auto-scroll loop keeps extending the range from here, so the selection
     * still grows while the pointer is held still outside the grid and no
     * further mousemove events arrive.
     */
    private _dragPointer: { x: number; y: number; } | null = null;
    /**
     * Row and column boundaries of the rendered grid, measured relative to the
     * table's top-left corner and cached for the duration of a drag. Table-relative
     * offsets don't move when a scroll container scrolls, so one measurement holds
     * for the whole drag.
     */
    private _dragEdges: { rows: number[]; cols: number[]; } | null = null;
    /** Pending auto-scroll frame while a drag-select is active. */
    private _autoScrollFrame: number | null = null;
    /** Snapshot of dataRows before sorting, for restore on 'none' */
    private _preSortRows: string[][] | null = null;
    private _resizeState: { col: number; startX: number; startWidth: number; } | null = null;
    /**
     * Column widths in pixels, keyed by {@link Column.id} rather than position.
     * This means that a width follows its column when columns are inserted,
     * deleted or moved, and when undo/redo swaps in a snapshot. Entries for
     * deleted columns are kept, because undo can bring the column back.
     */
    private _columnWidths = new Map<number, number>();

    constructor(container: HTMLElement, table: TableData, options: GridOptions = {}) {
        this.container = container;
        // Make the container programmatically focusable (not in the tab order) so
        // that selecting a row/column header — which blurs the cell inputs — can
        // park focus here, keeping keydowns within the keyboard handler's subtree.
        // Otherwise focus falls to <body> and Ctrl+C/X/V bypass the handler.
        this.container.tabIndex = -1;
        this.table = table;
        this.originalTable = cloneTable(table);
        this.options = options;
        this.gridElement = null;
        this.focusedCell = null;
        this.selectedColumns = new Set();
        this.selectedRows = new Set();
        this.allSelected = false;
        this.sortState = null;
        this._lastClickedColumn = null;
        this._lastClickedRow = null;
        this._preSortRows = null;
        this._resizeState = null;

        this._handleCellInput = this._handleCellInput.bind(this);
        this._handleSortClick = this._handleSortClick.bind(this);
        this._handleCellKeyDown = this._handleCellKeyDown.bind(this);
        this._handleCellFocus = this._handleCellFocus.bind(this);
        this._handleAlignmentClick = this._handleAlignmentClick.bind(this);
        this._handleColumnClick = this._handleColumnClick.bind(this);
        this._handleRowClick = this._handleRowClick.bind(this);
        this._handleCornerClick = this._handleCornerClick.bind(this);
        this._setColumnHover = this._setColumnHover.bind(this);
        this._setTableHover = this._setTableHover.bind(this);
        this._handleResizeStart = this._handleResizeStart.bind(this);
        this._handleResizeMove = this._handleResizeMove.bind(this);
        this._handleResizeEnd = this._handleResizeEnd.bind(this);
        this._handleDragMove = this._handleDragMove.bind(this);
        this._handleDragEnd = this._handleDragEnd.bind(this);
        this._autoScrollStep = this._autoScrollStep.bind(this);
        this._handleContainerKeyDown = this._handleContainerKeyDown.bind(this);
        this.container.addEventListener('keydown', this._handleContainerKeyDown);

        this._setMode('select');
        // The fit measures text with the fonts of the rendered cells, so the
        // grid must be rendered once before it.
        this.render();
        this.fitColumnWidths();
        this.render();
    }

    /**
     * Checks if the table has been modified.
     */
    hasChanges(): boolean {
        return !tablesEqual(this.table, this.originalTable);
    }

    /**
     * Gets the current table data.
     */
    getTable(): TableData {
        return this.table;
    }

    /** Width in pixels of each column, by position. */
    get columnWidths(): number[] {
        return this.table.columns.map(col => this._columnWidths.get(col.id) ?? DEFAULT_COLUMN_WIDTH);
    }

    /**
     * Sizes the given columns to their content, or every column when none are
     * given. Widths change only here and when the user drags a column border.
     * The caller re-renders.
     *
     * Does nothing unless the grid is rendered into a container that is in the
     * document, because the fonts are read from the rendered cells.
     */
    fitColumnWidths(columns?: Iterable<number>) {
        const fitted = this._measureColumnWidths();
        if (!fitted) return;
        for (const c of columns ?? fitted.keys()) {
            const column = this.table.columns[c];
            if (column) {
                this._columnWidths.set(column.id, fitted[c]);
            }
        }
    }

    /**
     * The width each column needs for its longest text, measured with the fonts
     * the cells render with. The header row is measured with its own font,
     * because it is bold. Null when there is no rendered cell to read the fonts
     * from.
     */
    private _measureColumnWidths(): number[] | null {
        const headerInput = this.container.querySelector('.cell.header-cell .cell-input');
        const dataInput = this.container.querySelector('.cell:not(.header-cell) .cell-input');
        if (!(headerInput instanceof HTMLElement) || !(dataInput instanceof HTMLElement)) return null;
        if (!headerInput.isConnected) return null;
        const ctx = getMeasureContext();
        if (!ctx) return null;

        const headerStyle = getComputedStyle(headerInput);
        const dataStyle = getComputedStyle(dataInput);
        const padding = parseFloat(dataStyle.paddingLeft) + parseFloat(dataStyle.paddingRight);

        const colCount = getColumnCount(this.table);
        const textWidths: number[] = new Array(colCount).fill(0);

        ctx.font = canvasFont(headerStyle);
        for (let c = 0; c < colCount; c++) {
            textWidths[c] = ctx.measureText(getCell(this.table, 0, c)).width;
        }

        ctx.font = canvasFont(dataStyle);
        for (let r = 1; r < getRowCount(this.table); r++) {
            for (let c = 0; c < colCount; c++) {
                textWidths[c] = Math.max(textWidths[c], ctx.measureText(getCell(this.table, r, c)).width);
            }
        }

        return textWidths.map(text => {
            const width = Math.ceil(text + padding + FIT_EXTRA_SPACE);
            return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, width));
        });
    }

    /**
     * Renders the grid.
     */
    render() {
        this.container.innerHTML = '';
        const columnWidths = this.columnWidths;

        const table = document.createElement('table');
        table.className = 'mte-grid';
        table.setAttribute('role', 'grid');
        table.setAttribute('aria-label', t('tableEditor'));
        table.setAttribute('aria-rowcount', String(getRowCount(this.table) + 1)); // +1 for column headers
        table.setAttribute('aria-colcount', String(getColumnCount(this.table) + 1)); // +1 for row numbers

        // Set min-width based on column widths to prevent shrinking
        const rowNumberWidth = 52; // Approximate width of row number column
        const totalWidth = columnWidths.reduce((sum, w) => sum + w, 0) + rowNumberWidth;
        table.style.minWidth = `${totalWidth}px`;

        // Create header row (column headers with letters and alignment)
        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');
        headerRow.setAttribute('role', 'row');
        headerRow.setAttribute('aria-rowindex', '1');

        // Corner cell (click to select all)
        const cornerCell = document.createElement('th');
        cornerCell.className = 'row-number corner-cell';
        cornerCell.setAttribute('role', 'button');
        cornerCell.setAttribute('title', t('selectAll') || 'Select all');
        cornerCell.setAttribute('aria-label', t('selectAll') || 'Select all');
        cornerCell.innerHTML = TABLE_ICON;
        cornerCell.onclick = this._handleCornerClick;
        cornerCell.onmouseenter = () => this._setTableHover(true);
        cornerCell.onmouseleave = () => this._setTableHover(false);
        if (this.allSelected) {
            cornerCell.classList.add('selected');
        }
        headerRow.appendChild(cornerCell);

        // Column headers
        const colCount = getColumnCount(this.table);
        for (let c = 0; c < colCount; c++) {
            const th = document.createElement('th');
            th.className = 'col-header';
            th.setAttribute('role', 'columnheader');
            th.setAttribute('data-col', String(c));
            th.style.width = `${columnWidths[c]}px`;
            th.style.minWidth = `${columnWidths[c]}px`;

            const content = document.createElement('div');
            content.className = 'col-header-content';

            const letter = document.createElement('span');
            letter.className = 'col-letter';
            letter.textContent = getColumnLetter(c);
            letter.setAttribute('title', t('selectColumn'));
            letter.onclick = (e) => this._handleColumnClick(c, e);
            letter.onmouseenter = () => this._setColumnHover(c, true);
            letter.onmouseleave = () => this._setColumnHover(c, false);

            const alignBtn = document.createElement('button');
            alignBtn.className = 'alignment-toggle';
            const alignmentName = t('alignment' + this.table.columns[c].alignment.charAt(0).toUpperCase() + this.table.columns[c].alignment.slice(1));
            alignBtn.setAttribute('title', `${t('alignment')}: ${alignmentName} (${t('clickToChange')})`);
            alignBtn.setAttribute('aria-label', `${t('column')} ${getColumnLetter(c)} ${t('alignment')}: ${alignmentName}`);
            alignBtn.innerHTML = getAlignmentIcon(this.table.columns[c].alignment);
            alignBtn.onmousedown = (e) => e.preventDefault();
            alignBtn.onclick = () => this._handleAlignmentClick(c);

            // Sort button
            const sortState = this.sortState?.column === c ? this.sortState.direction : 'none';
            const sortBtn = document.createElement('button');
            sortBtn.className = 'sort-toggle';
            if (sortState !== 'none') {
                sortBtn.classList.add('active');
            }
            sortBtn.setAttribute('title', t('sortColumn'));
            sortBtn.setAttribute('aria-label', `${t('sortColumn')} ${getColumnLetter(c)}`);
            sortBtn.innerHTML = getSortIcon();
            sortBtn.onmousedown = (e) => e.preventDefault();
            sortBtn.onclick = () => this._handleSortClick(c);

            content.appendChild(letter);
            content.appendChild(sortBtn);
            content.appendChild(alignBtn);
            th.appendChild(content);

            // Resize handle
            const resizeHandle = document.createElement('div');
            resizeHandle.className = 'col-resize-handle';
            resizeHandle.setAttribute('data-col', String(c));
            resizeHandle.setAttribute('title', t('resizeColumn'));
            resizeHandle.onmousedown = (e) => this._handleResizeStart(e, c);
            resizeHandle.ondblclick = (e) => this._handleResizeDoubleClick(e, c);
            th.appendChild(resizeHandle);

            headerRow.appendChild(th);
        }

        thead.appendChild(headerRow);
        table.appendChild(thead);

        // Create body (header row + data rows)
        const tbody = document.createElement('tbody');
        const rowCount = getRowCount(this.table);

        for (let r = 0; r < rowCount; r++) {
            const tr = document.createElement('tr');
            tr.setAttribute('role', 'row');
            tr.setAttribute('aria-rowindex', String(r + 2)); // +2 because column headers are row 1

            // Row number
            const rowNumCell = document.createElement('td');
            rowNumCell.className = 'row-number';
            rowNumCell.setAttribute('role', 'rowheader');
            rowNumCell.setAttribute('aria-label', r === 0 ? t('headerRow') : `${t('row')} ${r}`);
            if (this.selectedRows.has(r) || this.allSelected) {
                rowNumCell.classList.add('selected');
                rowNumCell.setAttribute('aria-selected', 'true');
            }
            rowNumCell.textContent = r === 0 ? 'H' : String(r);
            rowNumCell.onclick = (e) => this._handleRowClick(r, e);
            tr.appendChild(rowNumCell);

            // Data cells
            for (let c = 0; c < colCount; c++) {
                const td = document.createElement('td');
                td.className = 'cell';
                td.setAttribute('role', 'gridcell');
                td.setAttribute('aria-colindex', String(c + 2)); // +2 because row numbers are col 1
                td.setAttribute('data-row', String(r));
                td.setAttribute('data-col', String(c));
                td.setAttribute('data-align', this.table.columns[c].alignment);
                td.style.width = `${columnWidths[c]}px`;
                td.style.minWidth = `${columnWidths[c]}px`;

                if (r === 0) {
                    td.classList.add('header-cell');
                }

                if (this._isCellSelected(r, c)) {
                    td.classList.add('selected');
                    td.setAttribute('aria-selected', 'true');
                }

                td.onmousedown = (e) => this._handleCellMouseDown(r, c, e);

                const input = document.createElement('input');
                input.type = 'text';
                input.className = 'cell-input';
                input.value = getCell(this.table, r, c);
                input.setAttribute('data-row', String(r));
                input.setAttribute('data-col', String(c));
                input.setAttribute('aria-label', `${r === 0 ? t('header') : t('row') + ' ' + r}, ${t('column')} ${getColumnLetter(c)}`);
                input.oninput = this._handleCellInput;
                input.onkeydown = this._handleCellKeyDown;
                input.onfocus = this._handleCellFocus;

                td.appendChild(input);
                tr.appendChild(td);
            }

            tbody.appendChild(tr);
        }

        table.appendChild(tbody);

        // Wrap the table in a rounded, clipped container for the card-like look.
        const wrap = document.createElement('div');
        wrap.className = 'mte-grid-wrap';
        wrap.appendChild(table);
        this.container.appendChild(wrap);
        this.gridElement = table;

        // Focus first cell if nothing is focused
        if (!this.focusedCell) {
            this.focusCell(0, 0);
        }
    }

    /**
     * Re-renders while keeping the user in the cell they were editing.
     *
     * {@link render} rebuilds the DOM from scratch, so a focused cell input is
     * destroyed and focus falls to `<body>` — the caller is dropped out of the
     * grid entirely and the arrow keys stop navigating. Where a re-render is a
     * side effect of acting *on* the focused cell (a cell paste or cut), put
     * focus back on it afterwards, fully selected, exactly as arrow-key
     * navigation leaves a cell.
     *
     * Focus parked on the container — how a row/column/range selection keeps
     * keydowns reachable, see {@link focusContainer} — is left alone: moving it
     * into a cell input would clear that selection via {@link _handleCellFocus}.
     */
    renderPreservingFocus() {
        const restore = this._hasCellEditFocus() ? this.focusedCell : null;
        const mode = this._mode;
        this.render();
        if (restore) {
            this.focusCell(restore.row, restore.col, mode);
        }
    }

    /**
     * Whether one of this grid's cell inputs currently holds focus.
     */
    private _hasCellEditFocus(): boolean {
        const active = document.activeElement;
        return active instanceof HTMLInputElement &&
            active.classList.contains('cell-input') &&
            this.container.contains(active);
    }

    /**
     * Focuses a specific cell, landing in select mode unless told otherwise.
     *
     * Select is the right default because every caller is *navigation* — arrows,
     * Tab, Enter, a post-render restore. Arriving on a cell is not the same as
     * asking to type in it; only a click, a keystroke, or F2 means that.
     */
    focusCell(row: number, col: number, mode: CellMode = 'select') {
        const input = this._getInputAt(row, col);
        if (!input) return;
        // Only claim the upcoming focus event if there will be one: re-focusing
        // the cell that already has focus raises none, and the flag would then
        // sit armed and mislabel whatever focus arrives next.
        const arriving = document.activeElement !== input;
        this._modeChosen = arriving;
        this._setMode(mode);
        if (arriving) {
            input.focus();
        } else {
            // No focus event is coming, so do what _handleCellFocus would have
            // done: landing on one cell ends any block selection. This is what
            // collapses a Shift+Arrow range when an arrow stops at the table edge.
            this.clearSelection();
        }
        if (mode === 'select') input.select();
    }

    /**
     * Which unit the focused cell's keys act on. See {@link CellMode}.
     */
    getMode(): CellMode {
        return this._mode;
    }

    /**
     * Switches mode and reflects it in the DOM.
     *
     * The class goes on the container rather than the grid element because
     * {@link render} rebuilds the grid but never the container, so the mode
     * survives a re-render without having to be re-applied.
     *
     * Select mode leaves the value fully selected so that typing replaces it,
     * the way it always has; CSS hides both the caret and that selection, so the
     * cell reads as a selected *cell* rather than as selected *text*.
     */
    private _setMode(mode: CellMode, input?: HTMLInputElement | null) {
        this._mode = mode;
        this.container.classList.toggle('mte-mode-edit', mode === 'edit');
        this.container.classList.toggle('mte-mode-select', mode === 'select');
        if (mode === 'select' && input) input.select();
    }

    /**
     * Starts editing the focused cell's text.
     *
     * Any cell range is dropped: the keystroke that begins an edit is about this
     * one cell, and leaving the range armed would quietly re-aim the next Ctrl+C
     * or Delete at every cell in it.
     *
     * @param caret - `'end'` places the caret after the last character (what F2
     *   does); `'keep'` leaves it where the browser put it (what a click does).
     */
    private _enterEditMode(input: HTMLInputElement, caret: 'end' | 'keep' = 'keep') {
        if (this.hasBlockSelection()) this.clearSelection();
        this._setMode('edit');
        if (caret === 'end') {
            const end = input.value.length;
            input.setSelectionRange(end, end);
        }
    }

    /**
     * Leaves edit mode without moving off the cell.
     *
     * The value stays as typed (there is no separate commit step — edits reach
     * the model on every keystroke) and the whole of it becomes selected again,
     * exactly as arrow-navigating onto the cell would leave it.
     */
    private _enterSelectMode(row: number, col: number) {
        this._setMode('select', this._getInputAt(row, col));
    }

    /**
     * Clears selection.
     */
    clearSelection() {
        this.selectedColumns.clear();
        this.selectedRows.clear();
        this.allSelected = false;
        this._clearRange();
        this._updateSelectionStyles();
    }

    /**
     * Selects a rectangular range of cells between two corners (inclusive).
     * Mutually exclusive with row/column/all selection. Row index 0 is the
     * header row, so a range can include it.
     */
    selectRange(anchor: { row: number; col: number; }, focus: { row: number; col: number; }) {
        this.selectedColumns.clear();
        this.selectedRows.clear();
        this.allSelected = false;
        this._rangeAnchor = anchor;
        this._rangeFocus = focus;
        this.selectionRange = {
            startRow: Math.min(anchor.row, focus.row),
            startCol: Math.min(anchor.col, focus.col),
            endRow: Math.max(anchor.row, focus.row),
            endCol: Math.max(anchor.col, focus.col)
        };
        this._updateSelectionStyles();
    }

    /**
     * Returns the active rectangular cell range, or null.
     */
    getSelectionRange(): { startRow: number; startCol: number; endRow: number; endCol: number; } | null {
        return this.selectionRange;
    }

    /**
     * A reference cell inside the block selection, for when there is no focused
     * input to read the position off.
     *
     * {@link focusedCell} can be stale — clicking a row header never updates it —
     * so the position comes from the selection itself: the given corner of the
     * range where there is one, otherwise the top-left cell of whatever is
     * selected.
     *
     * @param corner - `'focus'` is the moving corner, which Shift+Arrow extends.
     *   `'anchor'` is the fixed corner, which a plain arrow moves from — the
     *   same cell it moves from after a Shift+Arrow range, where the anchor is
     *   the focused input.
     */
    private _selectionActiveCell(corner: 'focus' | 'anchor'): { row: number; col: number; } {
        const rangeCorner = corner === 'focus' ? this._rangeFocus : this._rangeAnchor;
        if (rangeCorner) return rangeCorner;
        if (this.selectionRange) {
            return { row: this.selectionRange.startRow, col: this.selectionRange.startCol };
        }
        if (this.selectedRows.size > 0) return { row: Math.min(...this.selectedRows), col: 0 };
        if (this.selectedColumns.size > 0) return { row: 0, col: Math.min(...this.selectedColumns) };
        return this.focusedCell ?? { row: 0, col: 0 };
    }

    /**
     * Handles keys while focus is parked on the container rather than in a cell
     * input — how a row/column/drag/select-all selection keeps keydowns
     * reachable, see {@link focusContainer}.
     *
     * Such a selection is plainly select mode, so the keys have to mean what
     * they mean on a selected cell: navigation moves from the selection's anchor
     * and Shift+navigation extends it, while Enter, Tab, F2 and typing act on the
     * anchor cell. Left out, they do nothing at all, which reads as the editor
     * having gone dead.
     *
     * Ctrl+C/X/V/Z, Ctrl+Enter, Delete and Alt+arrow are left alone: they are
     * the editor's own shortcuts, registered on this container or an ancestor.
     */
    private _handleContainerKeyDown(e: KeyboardEvent) {
        // A cell input handles its own keys; this only covers the parked case.
        if (e.target !== this.container) return;
        if (e.isComposing) return;

        const ctrl = e.ctrlKey || e.metaKey;
        const anchor = this._selectionActiveCell('anchor');

        if (isSelectAllKey(e)) {
            e.preventDefault();
            this.selectAll();
            return;
        }

        if (isNavigationKey(e.key)) {
            if (e.altKey) return;
            e.preventDefault();
            this._navigate(e, anchor, this._selectionActiveCell('focus'));
            return;
        }

        if (e.key === 'Tab' && !ctrl && !e.altKey) {
            e.preventDefault();
            this._moveForTab(anchor.row, anchor.col, e.shiftKey);
            return;
        }

        if (e.key === 'Enter' && !ctrl && !e.altKey) {
            e.preventDefault();
            this._moveForEnter(anchor.row, anchor.col, e.shiftKey);
            return;
        }

        if (e.key === 'F2') {
            e.preventDefault();
            this.focusCell(anchor.row, anchor.col);
            const input = this._getInputAt(anchor.row, anchor.col);
            if (input) this._enterEditMode(input, 'end');
            return;
        }

        // A key that types text: focus the anchor cell *without* cancelling the
        // key. The browser then inserts the text into the newly focused input,
        // where it replaces the selected contents, as typing on a selected cell
        // does. AltGr (Ctrl+Alt on Windows) types characters such as @ and | on
        // Nordic keyboards, and a dead key starts an accented letter.
        const altGr = e.getModifierState('AltGraph');
        const typesText = (e.key.length === 1 || e.key === 'Dead') && (altGr || (!ctrl && !e.altKey));
        if (typesText) {
            this.focusCell(anchor.row, anchor.col);
        }
    }

    /**
     * Whether a *block* of cells is selected — a range, whole rows, whole
     * columns, or the entire table — as opposed to a single focused cell.
     *
     * This is the line between "act on the selection" and "act on the cell", and
     * every caller that needs it was spelling the same four-way test out by hand.
     */
    hasBlockSelection(): boolean {
        return this.allSelected ||
            this.selectedColumns.size > 0 ||
            this.selectedRows.size > 0 ||
            this.selectionRange != null;
    }

    /**
     * Whether a cell is part of the current selection (row/col/all/range).
     */
    private _isCellSelected(row: number, col: number): boolean {
        if (this.allSelected) return true;
        if (this.selectedColumns.has(col)) return true;
        if (this.selectedRows.has(row)) return true;
        const r = this.selectionRange;
        return !!r && row >= r.startRow && row <= r.endRow && col >= r.startCol && col <= r.endCol;
    }

    /**
     * Clears sort state and pre-sort snapshot.
     * Call this when rows are structurally modified (add/remove/reorder).
     */
    clearSortState() {
        this.sortState = null;
        this._preSortRows = null;
    }

    /**
     * Selects a column (or adds to selection with modifier keys).
     * @param options.addToSelection - Add to existing selection (Ctrl/Cmd) (default: false)
     * @param options.rangeSelection - Select range from last clicked (Shift) (default: false)
     */
    selectColumn(colIndex: number, options: {addToSelection?: boolean, rangeSelection?: boolean} = {}) {
        const { addToSelection = false, rangeSelection = false } = options;

        // Column and row selection are mutually exclusive
        this.selectedRows.clear();
        this.allSelected = false;
        this._clearRange();

        if (rangeSelection && this._lastClickedColumn !== null) {
            // Select range from last clicked to current
            const start = Math.min(this._lastClickedColumn, colIndex);
            const end = Math.max(this._lastClickedColumn, colIndex);
            if (!addToSelection) {
                this.selectedColumns.clear();
            }
            for (let c = start; c <= end; c++) {
                this.selectedColumns.add(c);
            }
        } else if (addToSelection) {
            // Toggle this column in selection
            if (this.selectedColumns.has(colIndex)) {
                this.selectedColumns.delete(colIndex);
            } else {
                this.selectedColumns.add(colIndex);
            }
            this._lastClickedColumn = colIndex;
        } else {
            // Single selection - clear others
            this.selectedColumns.clear();
            this.selectedColumns.add(colIndex);
            this._lastClickedColumn = colIndex;
        }

        this._updateSelectionStyles();
    }

    /**
     * Selects a row (or adds to selection with modifier keys).
     * @param options.addToSelection - Add to existing selection (Ctrl/Cmd) (default: false)
     * @param options.rangeSelection - Select range from last clicked (Shift) (default: false)
     */
    selectRow(rowIndex: number, options: {addToSelection?: boolean, rangeSelection?: boolean} = {}) {
        const { addToSelection = false, rangeSelection = false } = options;

        // Column and row selection are mutually exclusive
        this.selectedColumns.clear();
        this.allSelected = false;
        this._clearRange();

        if (rangeSelection && this._lastClickedRow !== null) {
            // Select range from last clicked to current
            const start = Math.min(this._lastClickedRow, rowIndex);
            const end = Math.max(this._lastClickedRow, rowIndex);
            if (!addToSelection) {
                this.selectedRows.clear();
            }
            for (let r = start; r <= end; r++) {
                this.selectedRows.add(r);
            }
        } else if (addToSelection) {
            // Toggle this row in selection
            if (this.selectedRows.has(rowIndex)) {
                this.selectedRows.delete(rowIndex);
            } else {
                this.selectedRows.add(rowIndex);
            }
            this._lastClickedRow = rowIndex;
        } else {
            // Single selection - clear others
            this.selectedRows.clear();
            this.selectedRows.add(rowIndex);
            this._lastClickedRow = rowIndex;
        }

        this._updateSelectionStyles();
    }

    /**
     * Selects all cells in the table.
     */
    selectAll() {
        this.selectedColumns.clear();
        this.selectedRows.clear();
        this._clearRange();
        this.allSelected = true;
        this._updateSelectionStyles();
    }

    /**
     * Clears the rectangular cell-range state (without re-rendering styles).
     */
    private _clearRange() {
        this.selectionRange = null;
        this._rangeAnchor = null;
        this._rangeFocus = null;
    }

    /**
     * Gets an input element at a specific position.
     */
    private _getInputAt(row: number, col: number): HTMLInputElement | null {
        return this.container.querySelector(
            `input[data-row="${row}"][data-col="${col}"]`
        );
    }

    /**
     * Gets the cell (`<td>`) at a specific position.
     */
    private _getCellAt(row: number, col: number): HTMLElement | null {
        return this.container.querySelector(
            `.cell[data-row="${row}"][data-col="${col}"]`
        );
    }

    /**
     * Scrolls a cell into view, moving as little as possible and only when the
     * cell isn't already fully visible. `nearest` on both axes leaves the view
     * alone for a cell that's already on screen, so keyboard selection doesn't
     * jitter the grid on every press.
     */
    scrollCellIntoView(row: number, col: number) {
        this._getCellAt(row, col)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }

    /**
     * Updates selection styles.
     */
    private _updateSelectionStyles() {
        const cells = this.container.querySelectorAll('.cell');
        cells.forEach(cell => {
            const row = parseInt(cell.getAttribute('data-row') || '0');
            const col = parseInt(cell.getAttribute('data-col') || '0');

            if (this._isCellSelected(row, col)) {
                cell.classList.add('selected');
            } else {
                cell.classList.remove('selected');
            }
        });

        // Update row number selection
        const rowNumbers = this.container.querySelectorAll('td.row-number');
        rowNumbers.forEach((cell) => {
            const row = parseInt(cell.parentElement?.querySelector('.cell')?.getAttribute('data-row') || '0');
            if (this.allSelected || this.selectedRows.has(row)) {
                cell.classList.add('selected');
            } else {
                cell.classList.remove('selected');
            }
        });

        // Update column header selection
        const colHeaders = this.container.querySelectorAll('.col-header');
        colHeaders.forEach((header, index) => {
            if (this.allSelected || this.selectedColumns.has(index)) {
                header.classList.add('selected');
            } else {
                header.classList.remove('selected');
            }
        });

        // Update corner cell for select-all state
        const cornerCell = this.container.querySelector('th.row-number');
        if (cornerCell) {
            if (this.allSelected) {
                cornerCell.classList.add('selected');
            } else {
                cornerCell.classList.remove('selected');
            }
        }
    }

    /**
     * Handles cell input.
     */
    private _handleCellInput(e: Event) {
        const input = e.target as HTMLInputElement;
        const row = parseInt(input.getAttribute('data-row') || '0');
        const col = parseInt(input.getAttribute('data-col') || '0');

        setCell(this.table, row, col, input.value);

        // The value actually changed, so the user is typing *in* the cell rather
        // than acting *on* it. Switching mode here instead of on keydown means no
        // input method can slip past: AltGr combinations, IME composition and
        // dictation all raise `input` but not a keydown we could recognise.
        if (this._mode !== 'edit') this._enterEditMode(input);

        if (this.options.onChange) {
            this.options.onChange(this.table);
        }
    }

    /**
     * Handles cell focus.
     */
    private _handleCellFocus(e: FocusEvent) {
        const input = e.target as HTMLInputElement;
        const row = parseInt(input.getAttribute('data-row') || '0');
        const col = parseInt(input.getAttribute('data-col') || '0');

        // When the window or browser tab gets focus back, the browser refocuses
        // the input that had it. That is a return, not an arrival: the mode, the
        // caret and any Shift+Arrow range must stay as they were. Resetting to
        // select mode here selected the whole text, so the next key replaced
        // the cell the user was in the middle of editing.
        if (!this._modeChosen && input === this._lastFocusedInput) return;
        this._lastFocusedInput = input;

        this.focusedCell = { row, col };
        this.clearSelection();

        // Focus that nothing here initiated — tabbing in from the toolbar, a
        // browser restore — has no mode behind it, so start on the cell.
        if (!this._modeChosen) this._setMode('select', input);
        this._modeChosen = false;

        if (this.options.onCellFocus) {
            this.options.onCellFocus(row, col);
        }
    }

    /**
     * Handles keys in a focused cell input.
     */
    private _handleCellKeyDown(e: KeyboardEvent) {
        const input = e.target as HTMLInputElement;
        const row = parseInt(input.getAttribute('data-row') || '0');
        const col = parseInt(input.getAttribute('data-col') || '0');

        // An IME is building a character; its keys (Enter confirms) are not ours.
        if (e.isComposing) return;

        const editing = this._mode === 'edit';
        const ctrl = e.ctrlKey || e.metaKey;

        // Alt+<arrow> moves the row or column, and is handled by the editor's own
        // keyboard handler on the container. Acting on it here first would shift
        // the focused cell out from under that handler, which reads the focused
        // cell to decide *what* to move — so it would move the neighbouring row.
        if (isNavigationKey(e.key) && e.altKey) return;

        // F2 toggles the two modes in place, the one way to go back to acting on
        // the cell without leaving it (every other exit — Tab, Enter, Up, Down —
        // also moves, and Escape belongs to the dialog).
        if (e.key === 'F2') {
            e.preventDefault();
            if (editing) this._enterSelectMode(row, col);
            else this._enterEditMode(input, 'end');
            return;
        }

        // Ctrl+A selects the text while editing (the browser's default) and every
        // cell otherwise.
        if (isSelectAllKey(e)) {
            if (editing) return;
            e.preventDefault();
            this.selectAll();
            this.focusContainer();
            return;
        }

        if (isNavigationKey(e.key)) {
            // Left/Right and Home/End belong to the text while editing, with any
            // modifier: Ctrl moves by word, Shift selects text. At the text edge
            // the press simply does nothing — the input clamps the caret on its
            // own — so the mode never changes out from under the caret.
            const textKey = e.key === 'ArrowLeft' || e.key === 'ArrowRight' ||
                e.key === 'Home' || e.key === 'End';
            if (editing && textKey) return;

            // Everything else means the cell. Up/Down and PageUp/PageDown have no
            // use in a single-line input, so from edit mode they leave it, the way
            // Tab and Enter do. Select mode has to claim Home/End too: left to the
            // browser they would collapse the cell-wide selection that select mode
            // is drawn from, leaving a cell that shows neither caret nor selection.
            e.preventDefault();
            if (editing) this._enterSelectMode(row, col);
            this._navigate(e, { row, col }, this._rangeFocus ?? { row, col });
            return;
        }

        switch (e.key) {
            case 'Tab':
                e.preventDefault();
                this._moveForTab(row, col, e.shiftKey);
                break;

            case 'Enter':
                // Ctrl+Enter is the editor's "add row below" shortcut.
                if (ctrl) return;
                e.preventDefault();
                this._moveForEnter(row, col, e.shiftKey);
                break;

            case 'Delete':
            case 'Backspace':
                // In select mode the cell is the unit, so either key empties the
                // whole of it. A range/row/column selection is the editor's own
                // Delete shortcut to handle — clearing just this cell would empty
                // one cell out of the block the user had selected.
                if (!editing && !this.hasBlockSelection()) {
                    e.preventDefault();
                    input.value = '';
                    setCell(this.table, row, col, '');
                    if (this.options.onChange) {
                        this.options.onChange(this.table);
                    }
                }
                // Otherwise the browser edits the text, one character at a time.
                break;
        }
    }

    /**
     * Moves or extends the selection for a navigation key: the arrows, Home,
     * End, PageUp and PageDown, each with or without Ctrl.
     *
     * Shared by the cell input and the parked container, so a key means the
     * same thing whether one cell or a block is selected.
     *
     * @param active - The cell a plain key moves from.
     * @param moving - The corner of the range that Shift+key extends.
     */
    private _navigate(e: KeyboardEvent, active: CellPos, moving: CellPos) {
        if (e.shiftKey) {
            const target = this._navigationTarget(e, moving);
            this.selectRange(this._rangeAnchor ?? active, target);
            // A plain move rides along with the focus change, which the browser
            // scrolls into view; extending a range leaves focus where it is, so
            // the moving corner has to be kept in view by hand.
            this.scrollCellIntoView(target.row, target.col);
        } else {
            // At the table edge the target is this same cell. focusCell still
            // runs then, so the press ends any range, as it would anywhere else.
            const target = this._navigationTarget(e, active);
            this.focusCell(target.row, target.col);
        }
    }

    /**
     * Where a navigation key goes from a cell, clamped to the table.
     *
     * - Arrows move one cell; Ctrl+Arrow jumps (see {@link _jumpTarget}).
     * - Home/End go to the start/end of the row; Ctrl+Home/End to the first
     *   and last cell of the table.
     * - PageUp/PageDown move by one screen of rows (see {@link _pageRows}).
     */
    private _navigationTarget(e: KeyboardEvent, from: CellPos): CellPos {
        const lastRow = getRowCount(this.table) - 1;
        const lastCol = getColumnCount(this.table) - 1;
        const ctrl = e.ctrlKey || e.metaKey;
        const { row, col } = from;

        switch (e.key) {
            case 'ArrowUp':
                return ctrl ? this._jumpTarget(from, -1, 0) : { row: Math.max(0, row - 1), col };
            case 'ArrowDown':
                return ctrl ? this._jumpTarget(from, 1, 0) : { row: Math.min(lastRow, row + 1), col };
            case 'ArrowLeft':
                return ctrl ? this._jumpTarget(from, 0, -1) : { row, col: Math.max(0, col - 1) };
            case 'ArrowRight':
                return ctrl ? this._jumpTarget(from, 0, 1) : { row, col: Math.min(lastCol, col + 1) };
            case 'Home':
                return ctrl ? { row: 0, col: 0 } : { row, col: 0 };
            case 'End':
                return ctrl ? { row: lastRow, col: lastCol } : { row, col: lastCol };
            case 'PageUp':
                return { row: Math.max(0, row - this._pageRows()), col };
            case 'PageDown':
                return { row: Math.min(lastRow, row + this._pageRows()), col };
            default:
                return from;
        }
    }

    /**
     * The Ctrl+Arrow target, the way a spreadsheet does it: from a filled cell
     * whose neighbour is filled too, the last filled cell before an empty one;
     * otherwise the next filled cell. The table edge when there is none.
     */
    private _jumpTarget(from: CellPos, dRow: number, dCol: number): CellPos {
        const lastRow = getRowCount(this.table) - 1;
        const lastCol = getColumnCount(this.table) - 1;
        const step = (p: CellPos): CellPos => ({ row: p.row + dRow, col: p.col + dCol });
        const inside = (p: CellPos) => p.row >= 0 && p.row <= lastRow && p.col >= 0 && p.col <= lastCol;
        const filled = (p: CellPos) => getCell(this.table, p.row, p.col).trim() !== '';

        let current = step(from);
        if (!inside(current)) return from;

        if (filled(from) && filled(current)) {
            while (inside(step(current)) && filled(step(current))) current = step(current);
        } else {
            while (!filled(current) && inside(step(current))) current = step(current);
        }
        return current;
    }

    /**
     * How many rows PageUp/PageDown move: the rows that fit in the visible part
     * of the grid, less one, so the row the user was on stays in view.
     */
    private _pageRows(): number {
        const rowHeight = this.gridElement?.tBodies[0]?.rows[0]?.getBoundingClientRect().height ?? 0;
        if (rowHeight <= 0) return 1;
        return Math.max(1, Math.floor(this.container.clientHeight / rowHeight) - 1);
    }

    /**
     * Tab / Shift+Tab: the next / previous cell, wrapping to the next / previous
     * row. Tab on the very last cell adds a row and moves into it.
     */
    private _moveForTab(row: number, col: number, backward: boolean) {
        const rowCount = getRowCount(this.table);
        const colCount = getColumnCount(this.table);

        if (backward) {
            if (col > 0) this.focusCell(row, col - 1);
            else if (row > 0) this.focusCell(row - 1, colCount - 1);
            return;
        }

        if (col < colCount - 1) {
            this.focusCell(row, col + 1);
        } else if (row < rowCount - 1) {
            this.focusCell(row + 1, 0);
        } else {
            addRow(this.table, this.table.dataRows.length);
            this.clearSortState();
            if (this.options.onChange) {
                this.options.onChange(this.table);
            }
            this.render();
            requestAnimationFrame(() => this.focusCell(row + 1, 0));
        }
    }

    /**
     * Enter / Shift+Enter: one row down / up. At the table edge it stays on the
     * cell; that still means "done with this cell", so it leaves edit mode.
     */
    private _moveForEnter(row: number, col: number, up: boolean) {
        const target = up ? row - 1 : row + 1;
        this.focusCell(Math.max(0, Math.min(getRowCount(this.table) - 1, target)), col);
    }

    /**
     * Handles alignment toggle click.
     */
    private _handleAlignmentClick(colIndex: number) {
        cycleColumnAlignment(this.table, colIndex);
        // The button's mousedown keeps focus in the cell, so the cell must
        // survive the re-render or the keyboard goes dead.
        this.renderPreservingFocus();

        if (this.options.onChange) {
            this.options.onChange(this.table);
        }
    }

    /**
     * Handles sort toggle click.
     * Cycles through: none -> asc -> desc -> none
     * When cycling back to 'none', restores original row order.
     */
    private _handleSortClick(colIndex: number) {
        let newDirection: SortState = 'asc';

        if (this.sortState?.column === colIndex) {
            // Cycle through states
            switch (this.sortState.direction) {
                case 'asc':
                    newDirection = 'desc';
                    break;
                case 'desc':
                    newDirection = 'none';
                    break;
                default:
                    newDirection = 'asc';
            }
        }

        if (newDirection === 'none') {
            // Restore original row order if we have a snapshot
            if (this._preSortRows) {
                this.table.dataRows = this._preSortRows;
                this._preSortRows = null;
            }
            this.sortState = null;
        } else {
            // Save the original order before the first sort. This is deliberately a
            // shallow copy — the outer array is new but the row arrays are the *same*
            // objects the table holds, so cell edits made while sorted (which mutate
            // rows in place) are still there when the order is restored. Copying the
            // rows too would make restoring silently revert those edits.
            if (!this._preSortRows) {
                this._preSortRows = [...this.table.dataRows];
            }
            this.sortState = { column: colIndex, direction: newDirection };
            sortByColumn(this.table, colIndex, newDirection);
        }

        // Same reason as _handleAlignmentClick. Focus stays at the same position,
        // which now holds a different row, the way a spreadsheet keeps its
        // active cell when it sorts.
        this.renderPreservingFocus();

        if (this.options.onChange) {
            this.options.onChange(this.table);
        }
    }

    /**
     * Handles column header click.
     */
    private _handleColumnClick(colIndex: number, e: MouseEvent) {
        const addToSelection = e.ctrlKey || e.metaKey;
        const rangeSelection = e.shiftKey;

        this.selectColumn(colIndex, { addToSelection, rangeSelection });
        this.focusContainer();

        if (this.options.onColumnSelect) {
            this.options.onColumnSelect(colIndex);
        }
    }

    /**
     * Shows or hides hover preview for a full column.
     */
    private _setColumnHover(colIndex: number, hovering: boolean) {
        const header = this.container.querySelector(`.col-header[data-col="${colIndex}"]`);
        if (header) {
            header.classList.toggle('hover-preview', hovering);
        }

        const cells = this.container.querySelectorAll(`.cell[data-col="${colIndex}"]`);
        cells.forEach(cell => {
            cell.classList.toggle('hover-preview', hovering);
        });
    }

    /**
     * Shows or hides hover preview for the entire table.
     */
    private _setTableHover(hovering: boolean) {
        if (this.gridElement) {
            this.gridElement.classList.toggle('table-hover-preview', hovering);
        }
    }

    /**
     * Handles row number click.
     */
    private _handleRowClick(rowIndex: number, e: MouseEvent) {
        const addToSelection = e.ctrlKey || e.metaKey;
        const rangeSelection = e.shiftKey;

        this.selectRow(rowIndex, { addToSelection, rangeSelection });
        this.focusContainer();

        if (this.options.onRowSelect) {
            this.options.onRowSelect(rowIndex);
        }
    }

    /**
     * Handles corner cell click (select all).
     */
    private _handleCornerClick() {
        if (this.allSelected) {
            this.clearSelection();
        } else {
            this.selectAll();
        }
        this.focusContainer();
    }

    /**
     * Handles mousedown on a data cell.
     *
     * - Shift+click extends a rectangular range from the existing anchor (or the
     *   focused cell), suppressing edit focus.
     * - A plain press records a potential drag anchor but lets the input focus
     *   for editing; the range only begins once the pointer leaves the cell
     *   (see {@link _handleDragMove}).
     */
    private _handleCellMouseDown(row: number, col: number, e: MouseEvent) {
        if (e.button !== 0) return;

        if (e.shiftKey) {
            e.preventDefault();
            // focusedCell goes stale when a row or column header is clicked, so a
            // block selection supplies the anchor itself.
            const anchor = this._rangeAnchor ??
                (this.hasBlockSelection() && !this.allSelected ? this._selectionActiveCell('anchor') : null) ??
                this.focusedCell ?? { row, col };
            this.selectRange(anchor, { row, col });
            this._setMode('select');
            this.focusContainer();
            return;
        }

        // A plain click means "type here", so it enters edit mode with the caret
        // wherever the browser puts it. Setting the mode before the input takes
        // focus keeps _handleCellFocus from overriding it — and doing it here
        // rather than on focus covers clicking the cell that already has focus,
        // which raises no focus event but must still drop any armed cell range.
        this._modeChosen = document.activeElement !== this._getInputAt(row, col);
        if (this.hasBlockSelection()) this.clearSelection();
        this._setMode('edit');

        // Potential drag-select: remember the anchor and watch for movement.
        // No preventDefault here, so a simple click still focuses the input.
        this._dragAnchor = { row, col };
        this._dragging = false;
        document.addEventListener('mousemove', this._handleDragMove);
        document.addEventListener('mouseup', this._handleDragEnd);
    }

    /**
     * Extends the drag-select range as the pointer moves.
     */
    private _handleDragMove(e: MouseEvent) {
        if (!this._dragAnchor) return;

        this._dragPointer = { x: e.clientX, y: e.clientY };

        const target = this._cellAtPoint(e.clientX, e.clientY);
        if (!target) return;

        if (!this._dragging) {
            // Begin only once the pointer leaves the anchor cell, so a click
            // (mousedown + mouseup in place) still edits rather than selects.
            if (target.row === this._dragAnchor.row && target.col === this._dragAnchor.col) return;
            this._dragging = true;
            // The mousedown entered edit mode on the assumption of a click; the
            // pointer leaving the cell says otherwise — this is a cell selection.
            this._setMode('select');
            // Drop the text caret started by the mousedown and stop the browser
            // from selecting input text while we drag across cells.
            if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
            }
            this.gridElement?.classList.add('mte-selecting');
            this._startAutoScroll();
        }

        e.preventDefault();
        this.selectRange(this._dragAnchor, target);
    }

    /**
     * Resolves the cell a viewport point falls on, by measured geometry rather
     * than by hit-testing what's under the pointer.
     *
     * Hit-testing only answers for points that land on a rendered cell, which
     * ends a drag the moment the pointer reaches the edge of the window or
     * strays past the last row. Measuring instead means a point outside the
     * table still resolves — clamped to the nearest edge cell — so dragging
     * beyond the grid keeps extending the selection, the way a spreadsheet does.
     */
    private _cellAtPoint(x: number, y: number): { row: number; col: number; } | null {
        if (!this.gridElement) return null;

        if (!this._dragEdges) {
            this._dragEdges = this._measureCellEdges();
        }
        const edges = this._dragEdges;
        if (!edges) return null;

        const origin = this.gridElement.getBoundingClientRect();
        return {
            row: slotAt(edges.rows, y - origin.top),
            col: slotAt(edges.cols, x - origin.left)
        };
    }

    /**
     * Measures every row and column boundary relative to the table's top-left,
     * as `count + 1` offsets per axis.
     */
    private _measureCellEdges(): { rows: number[]; cols: number[]; } | null {
        if (!this.gridElement) return null;

        const origin = this.gridElement.getBoundingClientRect();
        const rows: number[] = [];
        const cols: number[] = [];

        const rowCount = getRowCount(this.table);
        for (let r = 0; r < rowCount; r++) {
            const rect = this._getCellAt(r, 0)?.getBoundingClientRect();
            if (!rect) return null;
            if (r === 0) rows.push(rect.top - origin.top);
            rows.push(rect.bottom - origin.top);
        }

        const colCount = getColumnCount(this.table);
        for (let c = 0; c < colCount; c++) {
            const rect = this._getCellAt(0, c)?.getBoundingClientRect();
            if (!rect) return null;
            if (c === 0) cols.push(rect.left - origin.left);
            cols.push(rect.right - origin.left);
        }

        return rows.length > 1 && cols.length > 1 ? { rows, cols } : null;
    }

    /**
     * Starts the loop that scrolls the grid while the pointer sits at or past
     * the edge of a scroll container.
     *
     * This runs on its own frames rather than off mousemove because a pointer
     * held still outside the window emits no events, and that's exactly when
     * the selection most needs to keep growing.
     */
    private _startAutoScroll() {
        if (this._autoScrollFrame === null) {
            this._autoScrollFrame = requestAnimationFrame(this._autoScrollStep);
        }
    }

    private _autoScrollStep() {
        this._autoScrollFrame = null;
        if (!this._dragging || !this._dragPointer || !this._dragAnchor) return;

        const { x, y } = this._dragPointer;
        if (this._scrollTowards(x, y)) {
            // Content moved under a stationary pointer, so it's over a new cell.
            const target = this._cellAtPoint(x, y);
            if (target) {
                this.selectRange(this._dragAnchor, target);
            }
        }

        this._autoScrollFrame = requestAnimationFrame(this._autoScrollStep);
    }

    /**
     * Scrolls the innermost enclosing scroller that can still move toward the
     * pointer. Walking outward means an exhausted inner scroller (the grid
     * pane scrolled to its end) hands off to the page, instead of the drag
     * simply stalling there.
     *
     * @returns Whether anything actually scrolled.
     */
    private _scrollTowards(x: number, y: number): boolean {
        for (const scroller of this._scrollAncestors()) {
            const isRoot = scroller === document.scrollingElement;
            // The root scroller's "viewport" is the window, not its own box,
            // which spans the whole (scrollable) document.
            const bounds = isRoot
                ? { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight }
                : scroller.getBoundingClientRect();

            const dx = autoScrollStep(x, bounds.left, bounds.right);
            const dy = autoScrollStep(y, bounds.top, bounds.bottom);
            if (dx === 0 && dy === 0) continue;

            const { scrollLeft, scrollTop } = scroller;
            scroller.scrollLeft += dx;
            scroller.scrollTop += dy;
            if (scroller.scrollLeft !== scrollLeft || scroller.scrollTop !== scrollTop) {
                return true;
            }
        }
        return false;
    }

    /**
     * The grid's enclosing scroll containers, innermost first, ending at the
     * page itself.
     */
    private _scrollAncestors(): HTMLElement[] {
        const scrollers: HTMLElement[] = [];

        let el: HTMLElement | null = this.container;
        while (el && el !== document.body && el !== document.documentElement) {
            if (isScrollable(el, getComputedStyle(el))) {
                scrollers.push(el);
            }
            el = el.parentElement;
        }

        const root = document.scrollingElement;
        if (root instanceof HTMLElement) {
            scrollers.push(root);
        }

        return scrollers;
    }

    /**
     * Ends a drag-select, parking focus on the container so the keyboard
     * handler (Ctrl+C/X/V, Delete) applies to the range.
     */
    private _handleDragEnd() {
        document.removeEventListener('mousemove', this._handleDragMove);
        document.removeEventListener('mouseup', this._handleDragEnd);

        if (this._autoScrollFrame !== null) {
            cancelAnimationFrame(this._autoScrollFrame);
            this._autoScrollFrame = null;
        }

        if (this._dragging) {
            this.gridElement?.classList.remove('mte-selecting');
            this._dragging = false;
            this.focusContainer();
        }
        this._dragAnchor = null;
        this._dragPointer = null;
        this._dragEdges = null;
    }

    /**
     * Parks keyboard focus on the grid container.
     *
     * Used after a row/column/select-all click so Ctrl+C/X/V and Delete reach
     * the editor's keyboard handler. Focuses the container (not a cell input,
     * which would clear the selection via {@link _handleCellFocus}).
     */
    focusContainer() {
        // Focus that later comes back to the last cell from here is a new
        // arrival, not a return (see _handleCellFocus).
        this._lastFocusedInput = null;
        this.container.focus({ preventScroll: true });
    }

    /**
     * Gets the currently focused cell position.
     */
    getFocusedCell(): { row: number; col: number; } | null {
        return this.focusedCell;
    }

    /**
     * Gets all selected column indices.
     */
    getSelectedColumns(): Set<number> {
        return this.selectedColumns;
    }

    /**
     * Gets all selected row indices.
     */
    getSelectedRows(): Set<number> {
        return this.selectedRows;
    }

    /**
     * Returns whether all cells are selected.
     */
    isAllSelected(): boolean {
        return this.allSelected;
    }

    /** Fits the column left of the double-clicked border to its content. */
    private _handleResizeDoubleClick(e: MouseEvent, colIndex: number) {
        e.preventDefault();
        e.stopPropagation();
        this.fitColumnWidths([colIndex]);
        this.renderPreservingFocus();
    }

    /**
     * Handles column resize start.
     */
    private _handleResizeStart(e: MouseEvent, colIndex: number) {
        e.preventDefault();
        e.stopPropagation();

        this._resizeState = {
            col: colIndex,
            startX: e.clientX,
            startWidth: this.columnWidths[colIndex]
        };

        // Add resizing class to handle and body
        const handle = e.target;
        if (!handle || !(handle instanceof Element)) return;

        handle.classList.add('resizing');
        document.body.classList.add('mte-resizing');

        // Listen for move and end events on document
        document.addEventListener('mousemove', this._handleResizeMove);
        document.addEventListener('mouseup', this._handleResizeEnd);
    }

    /**
     * Handles column resize move.
     */
    private _handleResizeMove(e: MouseEvent) {
        if (!this._resizeState) return;

        const delta = e.clientX - this._resizeState.startX;
        const newWidth = Math.max(MIN_COLUMN_WIDTH, this._resizeState.startWidth + delta);

        const column = this.table.columns[this._resizeState.col];
        if (column) {
            this._columnWidths.set(column.id, newWidth);
        }

        // Update column header width
        const th = this.container.querySelector(
            `.col-header:nth-child(${this._resizeState.col + 2})`
        );
        if (th instanceof HTMLElement) {
            th.style.width = `${newWidth}px`;
            th.style.minWidth = `${newWidth}px`;
        }

        // Update all cells in this column
        const cells = this.container.querySelectorAll(
            `.cell[data-col="${this._resizeState.col}"]`
        );
        cells.forEach(cell => {
            if (!(cell instanceof HTMLElement)) return;
            cell.style.width = `${newWidth}px`;
            cell.style.minWidth = `${newWidth}px`;
        });

        // Update table min-width
        const rowNumberWidth = 52;
        const totalWidth = this.columnWidths.reduce((sum, w) => sum + w, 0) + rowNumberWidth;
        if (this.gridElement) {
            this.gridElement.style.minWidth = `${totalWidth}px`;
        }
    }

    /**
     * Handles column resize end.
     */
    private _handleResizeEnd() {
        if (!this._resizeState) return;

        // Remove resizing class from handle and body
        const handle = this.container.querySelector(
            `.col-resize-handle[data-col="${this._resizeState.col}"]`
        );
        if (handle) {
            handle.classList.remove('resizing');
        }
        document.body.classList.remove('mte-resizing');

        this._resizeState = null;

        // Remove document listeners
        document.removeEventListener('mousemove', this._handleResizeMove);
        document.removeEventListener('mouseup', this._handleResizeEnd);
    }
}
