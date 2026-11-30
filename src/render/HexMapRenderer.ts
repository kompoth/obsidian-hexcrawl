import {
	App,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
	normalizePath,
	Platform,
	setIcon,
	TFolder,
} from "obsidian";
import type {
	HexCoord,
	HexcrawlBlockParams,
	HexHitTest,
	HexNoteData,
} from "../types";
import {
	gridBoundingBox,
	hexCenter,
	hexKey,
	hexNeighbors,
} from "./hexGeometry";
import { loadHexNotes } from "../dataLoaders";
import { resolveIconsFolder } from "../palette";
import { setupPanAndZoom } from "./PanZoom";
import {
	createDrawerItem,
	createDrawerToggleItem,
	renderDrawerEmpty,
	Toolbar,
} from "./Toolbar";
import type { DrawerSelection, ToolKind } from "./Toolbar";
import { PathTool } from "./PathTool";
import { BorderTool } from "./BorderTool";
import { TokensTool } from "./TokensTool";
import { TerrainLayer } from "./TerrainLayer";
import { HexHighlight } from "./HexHighlight";
import { IconsLayer } from "./IconsLayer";
import { GmIconsLayer } from "./GmIconsLayer";
import { UndoManager } from "./UndoManager";
import type { UndoableAction } from "./UndoManager";

const MIN_GUTTER = 20;

type HexNoteField = "hex-terrain" | "hex-icon" | "hex-gm-icon";

/** One field write applied to a hex note, with enough of its prior state to reverse it. */
interface FieldMutation {
	q: number;
	r: number;
	field: HexNoteField;
	prevValue: string | undefined;
	newValue: string | undefined;
	/** Whether the hex already had a note before this write — if not, this write created it,
	 *  and undoing it may need to delete that note again rather than just clearing a field. */
	noteExistedBefore: boolean;
}

/** Reads the note property a given frontmatter field maps to — shared by patch() and the
 *  "does this note have any other configured field" check in revertFieldMutation(). */
const FIELD_ACCESSORS: Record<
	HexNoteField,
	(note: HexNoteData) => string | undefined
> = {
	"hex-terrain": (note) => note.terrain,
	"hex-icon": (note) => note.icon,
	"hex-gm-icon": (note) => note.gmIcon,
};

/** Narrows away DrawerSelection's Move variant — brush/bucket never offer it, but the type is
 *  shared across every tool's drawer. */
function isPaintSelection(
	selection: DrawerSelection,
): selection is { erase: true } | { erase: false; value: string } {
	return !("move" in selection);
}

/** How many items a cancellable batch operation (bucket fill, out-of-bounds cleanup) runs
 *  concurrently before checking whether the user hit Cancel. */
const CANCEL_CHECK_BATCH_SIZE = 10;

/** Flips to true when the user hits the overlay's Cancel button, or the block is torn down
 *  (file closed, source edited) mid-operation. Checked between batches, not per item — an
 *  already-started batch's file I/O can't be aborted, so cancelling only stops scheduling
 *  further batches. */
interface CancelToken {
	cancelled: boolean;
}

export class HexMapRenderer extends MarkdownRenderChild {
	private folder: TFolder | null = null;
	private hexNotes = new Map<string, HexNoteData>();
	/** Hex keys with a note-creation currently in flight, so a double-click on the same
	 *  unconfigured hex can't race two vault.create() calls onto the same new file path. */
	private pendingCreates = new Set<string>();
	/** Hex key last painted by the current brush drag gesture, so dragging across a hex
	 *  doesn't re-fire the write on every pointermove while the pointer sits over it. */
	private lastPaintedKey: string | null = null;
	/** Mutations from the current brush drag-stroke, collected so the whole stroke undoes
	 *  as one step instead of one step per hex. */
	private strokeMutationPromises: Promise<FieldMutation | null>[] = [];
	/** Whether the Tools drawer's cleanup action is at its "Confirm Delete" step. */
	private toolsConfirmCleanup = false;
	/** Overlay shown over the map while a multi-note mutation (bucket fill, out-of-bounds
	 *  cleanup) is in flight — blocks input and signals that something's happening. */
	private loadingOverlayEl: HTMLElement | null = null;
	/** Optional "done/total" line below the spinner — set by whichever operation can report
	 *  granular progress (currently just the out-of-bounds cleanup's deletion step). */
	private loadingProgressEl: HTMLElement | null = null;
	/** The overlay's Cancel button — shown only while a cancellable batch operation is running. */
	private loadingCancelEl: HTMLElement | null = null;
	/** The cancel token for whichever batch operation is currently running, if any — set by
	 *  withBusy() for the duration of its call. */
	private activeCancelToken: CancelToken | null = null;

	private toolbar: Toolbar;
	private pathTool: PathTool;
	private borderTool: BorderTool;
	private tokensTool: TokensTool;
	private terrainLayer: TerrainLayer;
	private hexHighlight: HexHighlight;
	private iconsLayer: IconsLayer;
	private gmIconsLayer: GmIconsLayer;
	private undoManager = new UndoManager();
	/** Screen point -> (q, r) hex, for every tool/layer that used to find this via
	 *  elementFromPoint + a real per-hex element — a closure (not a bound method) so it's valid
	 *  to hand to another constructor before `terrainLayer` itself is assigned below. */
	private hexAt: HexHitTest = (clientX, clientY) =>
		this.terrainLayer.hexAt(clientX, clientY);

	constructor(
		private app: App,
		private container: HTMLElement,
		private params: HexcrawlBlockParams,
		private ctx: MarkdownPostProcessorContext,
	) {
		super(container);
		this.toolbar = new Toolbar(app, params, {
			onToolChange: () => {
				this.pathTool.reset();
				this.borderTool.reset();
				this.tokensTool.reset();
				this.toolsConfirmCleanup = false;
			},
			onDrawerSelectionChange: (selection) => {
				const moveActive = !!selection && "move" in selection;
				this.iconsLayer.setDragEnabled(
					moveActive && this.toolbar.activeTool === "icon",
				);
				this.gmIconsLayer.setDragEnabled(
					moveActive && this.toolbar.activeTool === "gm-icon",
				);
				const eraseActive =
					!!selection && "erase" in selection && selection.erase;
				this.tokensTool.setEraseEnabled(
					eraseActive && this.toolbar.activeTool === "token",
				);
			},
			populatePathDrawer: (scrollEl) => this.pathTool.populateDrawer(scrollEl),
			populateBorderDrawer: (scrollEl) =>
				this.borderTool.populateDrawer(scrollEl),
			populateTokenDrawer: (scrollEl) =>
				this.tokensTool.populateDrawer(scrollEl),
			populateToolsDrawer: (scrollEl) => this.populateToolsDrawer(scrollEl),
			populateLayersDrawer: (scrollEl) => this.populateLayersDrawer(scrollEl),
		});
		this.terrainLayer = new TerrainLayer(params);
		this.hexHighlight = new HexHighlight(params);
		this.pathTool = new PathTool(
			app,
			params,
			() => this.toolbar.refreshDrawer(),
			this.undoManager,
			this.hexAt,
			this.hexHighlight,
		);
		this.borderTool = new BorderTool(
			app,
			params,
			() => this.toolbar.refreshDrawer(),
			this.undoManager,
		);
		this.tokensTool = new TokensTool(
			app,
			params,
			() => this.toolbar.refreshDrawer(),
			this.undoManager,
			this.hexAt,
			this.hexHighlight,
		);
		this.iconsLayer = new IconsLayer(
			app,
			params,
			(fromQ, fromR, toQ, toR) =>
				void this.moveIconField("hex-icon", fromQ, fromR, toQ, toR),
			this.hexAt,
			this.hexHighlight,
		);
		this.gmIconsLayer = new GmIconsLayer(
			app,
			params,
			(fromQ, fromR, toQ, toR) =>
				void this.moveIconField("hex-gm-icon", fromQ, fromR, toQ, toR),
			this.hexAt,
			this.hexHighlight,
		);
	}

	/** Fires when `container` is detached from the preview (file closed, switched to source
	 *  mode and the block's text edited, etc.) — called by Obsidian via the MarkdownRenderChild
	 *  base once it notices, so a running batch operation doesn't keep mutating notes for a
	 *  map the user has already left. */
	onunload(): void {
		this.cancelActiveOperation();
	}

	render(): void {
		this.container.empty();
		this.container.addClass("hexcrawl-block");

		const folder = this.app.vault.getAbstractFileByPath(
			normalizePath(this.params.folder),
		);
		if (!(folder instanceof TFolder)) {
			this.container.createEl("pre", {
				text: `hexcrawl: folder not found: "${this.params.folder}"`,
			});
			return;
		}

		this.folder = folder;
		this.hexNotes = loadHexNotes(this.app, folder);
		this.buildGrid();
	}

	private buildGrid(): void {
		const {
			orientation,
			stagger,
			hexSize: radius,
			cols,
			rows,
			height,
			showCoords,
			pathsFolder,
			bordersFolder,
			tokensFolder,
		} = this.params;
		const pathsFolderObj = pathsFolder
			? this.app.vault.getAbstractFileByPath(normalizePath(pathsFolder))
			: undefined;
		this.pathTool.load(
			pathsFolderObj instanceof TFolder ? pathsFolderObj : null,
		);
		const bordersFolderObj = bordersFolder
			? this.app.vault.getAbstractFileByPath(normalizePath(bordersFolder))
			: undefined;
		this.borderTool.load(
			bordersFolderObj instanceof TFolder ? bordersFolderObj : null,
		);
		const tokensFolderObj = tokensFolder
			? this.app.vault.getAbstractFileByPath(normalizePath(tokensFolder))
			: undefined;
		this.tokensTool.load(
			tokensFolderObj instanceof TFolder ? tokensFolderObj : null,
		);

		const clipEl = this.container.createDiv({
			cls: "hexcrawl-clip",
			attr: { tabindex: "0" },
		});
		clipEl.style.height = `${height}px`;
		clipEl.addEventListener("keydown", (e) => this.handleUndoRedoKey(e));
		const viewportEl = clipEl.createDiv({ cls: "hexcrawl-viewport" });
		this.toolbar.mount(clipEl);

		this.loadingOverlayEl = clipEl.createDiv({
			cls: "hexcrawl-loading-overlay",
		});
		this.loadingOverlayEl.hidden = true;
		this.loadingOverlayEl.addEventListener("pointerdown", (e) =>
			e.stopPropagation(),
		);
		this.loadingOverlayEl.addEventListener("wheel", (e) => e.stopPropagation());
		setIcon(
			this.loadingOverlayEl.createDiv({ cls: "hexcrawl-loading-spinner" }),
			"loader-2",
		);
		this.loadingProgressEl = this.loadingOverlayEl.createDiv({
			cls: "hexcrawl-loading-progress",
		});
		this.loadingProgressEl.hidden = true;
		this.loadingCancelEl = this.loadingOverlayEl.createDiv({
			cls: "hexcrawl-loading-cancel",
			attr: { role: "button", tabindex: "0" },
			text: "Cancel",
		});
		this.loadingCancelEl.hidden = true;
		this.loadingCancelEl.addEventListener("click", () =>
			this.cancelActiveOperation(),
		);
		this.loadingCancelEl.addEventListener("keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				this.cancelActiveOperation();
			}
		});

		const gutter = showCoords ? Math.max(MIN_GUTTER, radius * 0.6) : 0;
		const bbox = gridBoundingBox(cols, rows, orientation, radius, stagger);
		const totalSize = {
			width: bbox.width + gutter,
			height: bbox.height + gutter,
		};
		viewportEl.style.width = `${totalSize.width}px`;
		viewportEl.style.height = `${totalSize.height}px`;

		// Stacking order, bottom to top: terrain colors, then borders, then paths, then icons,
		// then GM icons, then tokens — each renders after the last (and so on top of it) so
		// nothing crossing a hex ever paints over what's above it. Tokens are topmost, above
		// everything including the border-editing overlay.
		this.terrainLayer.mount(viewportEl);
		this.terrainLayer.render(this.hexNotes, gutter);

		this.borderTool.mount(viewportEl, gutter, totalSize);

		this.pathTool.mount(viewportEl, gutter, totalSize);

		this.iconsLayer.mount(viewportEl, totalSize);
		void this.iconsLayer.load(resolveIconsFolder(this.params)).then(() => {
			this.iconsLayer.render(this.hexNotes, gutter);
		});

		this.gmIconsLayer.mount(viewportEl, totalSize);
		void this.gmIconsLayer.load().then(() => {
			this.gmIconsLayer.render(this.hexNotes, gutter);
		});

		// Mounted last so its editing-only affordances (add-edge dots, end-removal hitareas)
		// always paint on top of paths/icons, regardless of where on the grid they fall.
		this.borderTool.mountOverlay(viewportEl, totalSize);

		// Tokens mount after everything else, including the border overlay, per the spec.
		this.tokensTool.mount(viewportEl, gutter, totalSize);

		// Mounted last of all so the drag drop-target outline always paints on top.
		this.hexHighlight.mount(viewportEl);

		if (showCoords)
			this.renderAxisLabels(
				viewportEl,
				orientation,
				radius,
				cols,
				rows,
				gutter,
			);

		setupPanAndZoom(
			this.container,
			this.ctx,
			clipEl,
			viewportEl,
			totalSize,
			(e) => this.handleClick(e),
			() =>
				this.toolbar.activeTool === "brush" &&
				this.toolbar.drawerSelection !== null,
			(e) => this.paintAt(e),
			() => void this.endPaintStroke(),
		);
	}

	/**
	 * Undo is Cmd+Z / redo Cmd+Shift+Z on macOS (its OS-standard shortcuts); Ctrl+Z / Ctrl+Y
	 * elsewhere. Scoped to clipEl (focused on every pointerdown inside the map) rather than
	 * the document, so it doesn't fight with Obsidian's own editor undo while a note is open.
	 */
	private handleUndoRedoKey(e: KeyboardEvent): void {
		const key = e.key.toLowerCase();
		if (key !== "z" && key !== "y") return;

		const isUndo = Platform.isMacOS
			? e.metaKey && !e.shiftKey && key === "z"
			: e.ctrlKey && !e.shiftKey && key === "z";
		const isRedo = Platform.isMacOS
			? e.metaKey && e.shiftKey && key === "z"
			: e.ctrlKey && key === "y";
		if (!isUndo && !isRedo) return;

		e.preventDefault();
		e.stopPropagation();
		void (isUndo ? this.undoManager.undo() : this.undoManager.redo());
	}

	private renderAxisLabels(
		viewportEl: HTMLElement,
		orientation: HexcrawlBlockParams["orientation"],
		radius: number,
		cols: number,
		rows: number,
		gutter: number,
	): void {
		for (let q = 0; q < cols; q++) {
			const x =
				gutter + hexCenter(q, 0, orientation, radius, this.params.stagger).cx;
			const labelEl = viewportEl.createDiv({
				cls: "hexcrawl-axis-label",
				text: String(q),
			});
			labelEl.style.left = `${x}px`;
			labelEl.style.top = `${gutter / 2}px`;
		}
		for (let r = 0; r < rows; r++) {
			const y =
				gutter + hexCenter(0, r, orientation, radius, this.params.stagger).cy;
			const labelEl = viewportEl.createDiv({
				cls: "hexcrawl-axis-label",
				text: String(r),
			});
			labelEl.style.left = `${gutter / 2}px`;
			labelEl.style.top = `${y}px`;
		}
	}

	/** Layers tool's drawer: one toggle per layer, independent of one another (not single-select). */
	private populateLayersDrawer(scrollEl: HTMLElement): void {
		const layers = [
			this.terrainLayer,
			this.borderTool,
			this.pathTool,
			this.iconsLayer,
			this.gmIconsLayer,
			this.tokensTool,
		] as const;
		const labels = [
			"Terrain",
			"Borders",
			"Paths",
			"Icons",
			"GM Icons",
			"Tokens",
		] as const;
		layers.forEach((layer, i) => {
			createDrawerToggleItem(
				scrollEl,
				labels[i],
				() => layer.isVisible,
				() => layer.setVisible(!layer.isVisible),
			);
		});
	}

	/** Hex notes whose hex-q/hex-r fall outside the grid's current cols/rows — e.g. left behind
	 *  after the grid was resized smaller. */
	private outOfBoundsHexes(): {
		key: string;
		q: number;
		r: number;
		note: HexNoteData;
	}[] {
		const { cols, rows } = this.params;
		const result: { key: string; q: number; r: number; note: HexNoteData }[] =
			[];
		for (const [key, note] of this.hexNotes) {
			const [q, r] = key.split(",").map(Number);
			if (q < 0 || q >= cols || r < 0 || r >= rows)
				result.push({ key, q, r, note });
		}
		return result;
	}

	/** Tools tool's drawer: a single cleanup action, with a Keep/Confirm Delete step since it's
	 *  destructive (deletes notes outright, unlike every other tool's reversible field edits,
	 *  and isn't on the undo stack — the empty-state line below Confirm Delete explains why). */
	private populateToolsDrawer(scrollEl: HTMLElement): void {
		const outOfBounds = this.outOfBoundsHexes();

		if (this.toolsConfirmCleanup) {
			const { previewEl: keepPreview } = createDrawerItem(
				scrollEl,
				"Keep",
				() => {
					this.toolsConfirmCleanup = false;
					this.toolbar.refreshDrawer();
				},
			);
			setIcon(keepPreview, "x");

			const { previewEl: confirmPreview } = createDrawerItem(
				scrollEl,
				"Confirm Delete",
				() => {
					this.toolsConfirmCleanup = false;
					void this.removeHexNotes(outOfBounds);
				},
			);
			setIcon(confirmPreview, "trash-2");
			confirmPreview.addClass("is-danger");

			renderDrawerEmpty(
				scrollEl,
				this.getTrashOption() === "none"
					? "Permanent delete is on, so this cannot be undone."
					: "Not undoable here. Restore manually from trash if needed.",
			);
			return;
		}

		if (outOfBounds.length === 0) {
			renderDrawerEmpty(scrollEl, "No hexes outside the map");
			return;
		}

		const { previewEl } = createDrawerItem(
			scrollEl,
			`Remove ${outOfBounds.length} Out-of-Bounds Hex${outOfBounds.length === 1 ? "" : "es"}`,
			() => {
				this.toolsConfirmCleanup = true;
				this.toolbar.refreshDrawer();
			},
		);
		setIcon(previewEl, "trash-2");
	}

	/**
	 * Permanently deletes the given hex notes via Obsidian's own trash (system trash, local
	 * .trash/ folder, or permanent delete, per the user's vault settings). Not pushed onto
	 * this plugin's undo stack — there's no API to reconstruct a trashed file afterward
	 * short of keeping its full content in memory, which doesn't scale to a large cleanup.
	 */
	private async removeHexNotes(
		entries: { key: string; q: number; r: number; note: HexNoteData }[],
	): Promise<void> {
		if (entries.length === 0) return;
		await this.withBusy(async (token) => {
			let deleted = 0;
			this.setLoadingProgress(`0/${entries.length}`);
			await this.runCancellable(entries, token, async (e) => {
				await this.app.fileManager.trashFile(e.note.file);
				this.hexNotes.delete(e.key);
				this.terrainLayer.updateHex(e.q, e.r, undefined);
				this.iconsLayer.updateHex(e.q, e.r, undefined);
				this.gmIconsLayer.updateHex(e.q, e.r, undefined);
				deleted++;
				this.setLoadingProgress(`${deleted}/${entries.length}`);
			});
		});
	}

	/** Obsidian's vault-wide trash preference — undocumented in the public API but commonly
	 *  read this way; falls back to "system" (Obsidian's own default) if unavailable. */
	private getTrashOption(): "local" | "system" | "none" {
		const value = (
			this.app.vault as unknown as { getConfig(key: string): unknown }
		).getConfig("trashOption");
		return value === "local" || value === "system" || value === "none"
			? value
			: "system";
	}

	/** Shows the loading overlay (and, if `cancellable`, its Cancel button) only once `fn` has
	 *  been running for a bit, so a quick mutation (a handful of hexes) doesn't flash a spinner
	 *  that's gone before it can be read. Hands `fn` a cancel token meant to be checked between
	 *  batches of work — see runCancellable(). */
	private async withBusy<T>(
		fn: (token: CancelToken) => Promise<T>,
		cancellable = true,
	): Promise<T> {
		const token: CancelToken = { cancelled: false };
		this.activeCancelToken = token;
		const timer = window.setTimeout(() => {
			if (this.loadingOverlayEl) this.loadingOverlayEl.hidden = false;
			if (this.loadingCancelEl) this.loadingCancelEl.hidden = !cancellable;
		}, 150);
		try {
			return await fn(token);
		} finally {
			window.clearTimeout(timer);
			if (this.activeCancelToken === token) this.activeCancelToken = null;
			if (this.loadingOverlayEl) this.loadingOverlayEl.hidden = true;
			if (this.loadingCancelEl) this.loadingCancelEl.hidden = true;
			this.setLoadingProgress(null);
		}
	}

	/** Sets (or hides, if `null`) the "done/total" line below the loading spinner. */
	private setLoadingProgress(text: string | null): void {
		if (!this.loadingProgressEl) return;
		this.loadingProgressEl.hidden = text === null;
		if (text !== null) this.loadingProgressEl.setText(text);
	}

	/** Cancels whichever withBusy() operation is currently running, if any — called from the
	 *  overlay's Cancel button, or from onunload() when the block goes away mid-operation.
	 *  Can't un-start already-dispatched file I/O, so this only stops scheduling further
	 *  batches of work. */
	private cancelActiveOperation(): void {
		if (this.activeCancelToken) this.activeCancelToken.cancelled = true;
	}

	/** Runs `fn` over `items` in concurrent batches, checking `token` between batches so a
	 *  cancel stops scheduling further work — an already-dispatched batch still runs to
	 *  completion, since vault file I/O can't be aborted mid-flight. */
	private async runCancellable<I>(
		items: I[],
		token: CancelToken,
		fn: (item: I) => Promise<void>,
	): Promise<void> {
		for (let i = 0; i < items.length; i += CANCEL_CHECK_BATCH_SIZE) {
			if (token.cancelled) return;
			await Promise.all(items.slice(i, i + CANCEL_CHECK_BATCH_SIZE).map(fn));
		}
	}

	/**
	 * With a tool active, a click paints/erases/fills the clicked hex (or drives the Path
	 * tool's own state machine) instead of opening any note — editing mode fully replaces
	 * the browsing-mode click behavior.
	 */
	private handleClick(e: PointerEvent): void {
		// e.target isn't usable here: clipEl holds pointer capture (for dragging),
		// which retargets it to clipEl itself — an ancestor of every path/border line, so
		// closest() on it can never find them. elementFromPoint isn't affected. Terrain has
		// no element of its own to find this way anymore — hexAt() is math against the grid,
		// not a DOM lookup, so it works regardless of what elementFromPoint returns.
		const hit = document.elementFromPoint(e.clientX, e.clientY);
		if (!hit) return;
		const hex = this.terrainLayer.hexAt(e.clientX, e.clientY);

		const activeTool = this.toolbar.activeTool;

		if (activeTool === "path") {
			this.pathTool.handleClick(hit, hex);
			return;
		}

		if (activeTool === "border") {
			const clickWorld = this.terrainLayer.toWorld(e.clientX, e.clientY);
			this.borderTool.handleClick(hit, clickWorld, hex);
			return;
		}

		if (activeTool === "token") {
			this.tokensTool.handleClick(hex);
			return;
		}

		if (activeTool) {
			if (!hex) return;
			void this.runTool(hex.q, hex.r, activeTool, this.toolbar.drawerSelection);
			return;
		}

		// A path/border line still carries data-note-path directly; prefer it over the
		// underlying hex so clicking precisely on a line opens that line's note.
		const el = hit.closest("[data-note-path]");
		if (el) {
			const notePath = el.getAttribute("data-note-path");
			const file = notePath
				? (this.pathTool.findFile(notePath) ??
					this.borderTool.findFile(notePath))
				: undefined;
			if (file) void this.app.workspace.getLeaf(true).openFile(file);
			return;
		}

		if (!hex) return;
		const note = this.hexNotes.get(hexKey(hex.q, hex.r));
		if (note) void this.app.workspace.getLeaf(true).openFile(note.file);
	}

	/**
	 * Brush drag-paint: fires on pointerdown and every pointermove while the brush tool is
	 * active, painting each new hex the pointer crosses into (deduped against the last
	 * painted hex so holding still over one hex doesn't re-fire the write). Mutations are
	 * collected rather than pushed to the undo stack immediately — endPaintStroke() bundles
	 * the whole drag into a single undo step once the pointer is released.
	 */
	private paintAt(e: PointerEvent): void {
		if (e.type === "pointerdown") {
			this.lastPaintedKey = null;
			this.strokeMutationPromises = [];
		}

		const hex = this.terrainLayer.hexAt(e.clientX, e.clientY);
		if (!hex) return;
		const { q, r } = hex;

		const key = hexKey(q, r);
		if (key === this.lastPaintedKey) return;
		this.lastPaintedKey = key;

		const selection = this.toolbar.drawerSelection;
		if (!selection || !isPaintSelection(selection)) return;
		this.strokeMutationPromises.push(
			this.writeHexField(
				q,
				r,
				"hex-terrain",
				selection.erase ? undefined : selection.value,
			),
		);
	}

	/** Bundles the current brush drag-stroke's mutations into a single undo step. */
	private async endPaintStroke(): Promise<void> {
		const promises = this.strokeMutationPromises;
		this.strokeMutationPromises = [];
		const mutations = (await Promise.all(promises)).filter(
			(m): m is FieldMutation => m !== null,
		);
		if (mutations.length > 0)
			this.undoManager.push(this.makeFieldAction(mutations));
	}

	private async runTool(
		q: number,
		r: number,
		activeTool: Exclude<ToolKind, "path" | "border" | "token">,
		selection: DrawerSelection | null,
	): Promise<void> {
		if (!selection) return;

		switch (activeTool) {
			case "brush": {
				if (!isPaintSelection(selection)) break;
				const m = await this.writeHexField(
					q,
					r,
					"hex-terrain",
					selection.erase ? undefined : selection.value,
				);
				if (m) this.undoManager.push(this.makeFieldAction([m]));
				break;
			}
			case "icon": {
				if (!isPaintSelection(selection)) break; // moving is done by dragging the icon itself
				const m = await this.writeHexField(
					q,
					r,
					"hex-icon",
					selection.erase ? undefined : selection.value,
				);
				if (m) this.undoManager.push(this.makeFieldAction([m]));
				break;
			}
			case "gm-icon": {
				if (!isPaintSelection(selection)) break; // moving is done by dragging the icon itself
				const m = await this.writeHexField(
					q,
					r,
					"hex-gm-icon",
					selection.erase ? undefined : selection.value,
				);
				if (m) this.undoManager.push(this.makeFieldAction([m]));
				break;
			}
			case "bucket":
				if (!isPaintSelection(selection)) break;
				if (!selection.erase) await this.bucketFill(q, r, selection.value);
				break;
			case "layers":
			case "tools":
				break; // Neither tool has a per-hex click effect.
			default:
				activeTool satisfies never;
		}
	}

	/** Flood-fills the contiguous region of hexes sharing the clicked hex's current hex-terrain,
	 *  as a single undo step. */
	private async bucketFill(q: number, r: number, value: string): Promise<void> {
		const { cols, rows, orientation, stagger } = this.params;
		const startTerrain = this.hexNotes.get(hexKey(q, r))?.terrain;

		const visited = new Set<string>();
		const stack: HexCoord[] = [{ q, r }];
		const region: HexCoord[] = [];

		while (stack.length > 0) {
			const cur = stack.pop()!;
			if (cur.q < 0 || cur.q >= cols || cur.r < 0 || cur.r >= rows) continue;
			const key = hexKey(cur.q, cur.r);
			if (visited.has(key)) continue;
			visited.add(key);
			if (this.hexNotes.get(key)?.terrain !== startTerrain) continue;
			region.push(cur);
			for (const n of hexNeighbors(cur.q, cur.r, orientation, stagger)) {
				if (!visited.has(hexKey(n.q, n.r))) stack.push(n);
			}
		}

		const mutations: FieldMutation[] = [];
		await this.withBusy((token) =>
			this.runCancellable(region, token, async (cell) => {
				const m = await this.writeHexField(
					cell.q,
					cell.r,
					"hex-terrain",
					value,
				);
				if (m) mutations.push(m);
			}),
		);
		// Pushed even on a partial (cancelled) fill, so whatever did get painted is still undoable.
		if (mutations.length > 0)
			this.undoManager.push(this.makeFieldAction(mutations));
	}

	/**
	 * Applies a field write and returns enough of its prior state to undo it later — or null
	 * if the value didn't actually change (nothing to undo). Doesn't touch the undo stack
	 * itself: callers batch mutations (a whole brush stroke, a whole bucket fill) into one
	 * undo step before pushing.
	 */
	private async writeHexField(
		q: number,
		r: number,
		field: HexNoteField,
		value: string | undefined,
	): Promise<FieldMutation | null> {
		const key = hexKey(q, r);
		const existing = this.hexNotes.get(key);
		const prevValue = existing && FIELD_ACCESSORS[field](existing);
		if (prevValue === value) return null;
		await this.applyFieldValue(q, r, field, value);
		return {
			q,
			r,
			field,
			prevValue,
			newValue: value,
			noteExistedBefore: !!existing,
		};
	}

	/**
	 * Moves an icon/gm-icon field's explicit value from one hex to another — clearing it at the
	 * source and setting it at the target — as a single undo step. No-op if the source hex has
	 * no explicit value for `field` (only reachable via a bug in the drag gesture, since the
	 * layers only make an icon draggable once it has one) or if source and target are the same.
	 */
	private async moveIconField(
		field: "hex-icon" | "hex-gm-icon",
		fromQ: number,
		fromR: number,
		toQ: number,
		toR: number,
	): Promise<void> {
		if (fromQ === toQ && fromR === toR) return;
		const fromNote = this.hexNotes.get(hexKey(fromQ, fromR));
		const value = fromNote && FIELD_ACCESSORS[field](fromNote);
		if (value === undefined) return;

		const clearMutation = await this.writeHexField(
			fromQ,
			fromR,
			field,
			undefined,
		);
		const setMutation = await this.writeHexField(toQ, toR, field, value);
		const mutations = [clearMutation, setMutation].filter(
			(m): m is FieldMutation => m !== null,
		);
		if (mutations.length > 0)
			this.undoManager.push(this.makeFieldAction(mutations));
	}

	/**
	 * Sets or clears one frontmatter field on the hex note at (q, r) — updating the existing
	 * note via processFrontMatter, or creating a new "_r{r}_q{q}.md" note if the hex was
	 * previously unconfigured (clearing an already-empty hex is a no-op: nothing to create).
	 * Patches the live DOM in place afterward rather than re-rendering the whole map, so pan/
	 * zoom/tool state survives.
	 */
	private async applyFieldValue(
		q: number,
		r: number,
		field: HexNoteField,
		value: string | undefined,
	): Promise<void> {
		const key = hexKey(q, r);
		const existing = this.hexNotes.get(key);
		const patch = (base: {
			terrain?: string;
			icon?: string;
			gmIcon?: string;
		}) => ({
			terrain: field === "hex-terrain" ? value : base.terrain,
			icon: field === "hex-icon" ? value : base.icon,
			gmIcon: field === "hex-gm-icon" ? value : base.gmIcon,
		});

		if (existing) {
			await this.app.fileManager.processFrontMatter(
				existing.file,
				(fm: Record<string, unknown>) => {
					if (value === undefined) delete fm[field];
					else fm[field] = value;
				},
			);
			const updated: HexNoteData = { ...existing, ...patch(existing) };
			this.hexNotes.set(key, updated);
			this.terrainLayer.updateHex(q, r, updated);
			this.iconsLayer.updateHex(q, r, updated);
			this.gmIconsLayer.updateHex(q, r, updated);
			return;
		}

		if (value === undefined || !this.folder) return;
		if (this.pendingCreates.has(key)) return;
		this.pendingCreates.add(key);
		try {
			const path = normalizePath(`${this.folder.path}/_r${r}_q${q}.md`);
			const content = `---\nhex-q: ${q}\nhex-r: ${r}\n${field}: ${JSON.stringify(value)}\n---\n`;
			const file = await this.app.vault.create(path, content);
			const created: HexNoteData = {
				file,
				name: file.basename,
				...patch({}),
			};
			this.hexNotes.set(key, created);
			this.terrainLayer.updateHex(q, r, created);
			this.iconsLayer.updateHex(q, r, created);
			this.gmIconsLayer.updateHex(q, r, created);
		} finally {
			this.pendingCreates.delete(key);
		}
	}

	/**
	 * Reverses one mutation for undo. If the mutation created the note (it didn't exist
	 * before), clearing the field again may leave the note fully unconfigured — in that case
	 * the note is deleted outright, matching the hex's true prior state.
	 */
	private async revertFieldMutation(m: FieldMutation): Promise<void> {
		if (m.noteExistedBefore) {
			await this.applyFieldValue(m.q, m.r, m.field, m.prevValue);
			return;
		}

		const key = hexKey(m.q, m.r);
		const existing = this.hexNotes.get(key);
		if (!existing) return;
		const hasOtherField = (Object.keys(FIELD_ACCESSORS) as HexNoteField[]).some(
			(field) =>
				field !== m.field && FIELD_ACCESSORS[field](existing) !== undefined,
		);
		if (hasOtherField) {
			await this.applyFieldValue(m.q, m.r, m.field, undefined);
			return;
		}

		await this.app.fileManager.trashFile(existing.file);
		this.hexNotes.delete(key);
		this.terrainLayer.updateHex(m.q, m.r, undefined);
		this.iconsLayer.updateHex(m.q, m.r, undefined);
		this.gmIconsLayer.updateHex(m.q, m.r, undefined);
	}

	private makeFieldAction(mutations: FieldMutation[]): UndoableAction {
		return {
			undo: async () => {
				for (let i = mutations.length - 1; i >= 0; i--)
					await this.revertFieldMutation(mutations[i]);
			},
			redo: async () => {
				for (const m of mutations)
					await this.applyFieldValue(m.q, m.r, m.field, m.newValue);
			},
		};
	}
}
