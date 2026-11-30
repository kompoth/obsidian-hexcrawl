import type { HexCoord, HexcrawlBlockParams, HexNoteData } from "../types";
import {
	gridBoundingBox,
	hexCenter,
	hexKey,
	hexSize,
	hexVertices,
} from "./hexGeometry";
import { resolveHexColor } from "../palette";

/**
 * The hex grid's terrain-color layer. Painted onto a single canvas rather than one element
 * per hex — at large grids (tens of thousands of cells) that many live DOM nodes is the
 * actual cost, not what paint properties they carry (confirmed by benchmarking before this
 * was written). Click/hover hit-testing against a canvas has no `elementFromPoint` to lean
 * on, so `hexAt()` inverts the same hexCenter math render() uses to place each hex.
 */
export class TerrainLayer {
	private canvasEl: HTMLCanvasElement | null = null;
	private ctx: CanvasRenderingContext2D | null = null;
	private hexColors = new Map<string, string>();
	private visible = true;
	private gutter = 0;
	private totalSize = { width: 0, height: 0 };
	/** Resolved once from CSS at mount time — canvas fillStyle/strokeStyle can't reference
	 *  var(...) directly. Doesn't react to a later theme change; same trade-off as accepting
	 *  blur at high zoom (see HexMapRenderer's canvas-migration notes). */
	private bgColor = "";
	private borderColor = "";

	constructor(private params: HexcrawlBlockParams) {}

	mount(viewportEl: HTMLElement): void {
		this.canvasEl = viewportEl.createEl("canvas", {
			cls: ["hexcrawl-layer", "hexcrawl-layer-terrain"],
		});
		this.ctx = this.canvasEl.getContext("2d");
		const style = getComputedStyle(this.canvasEl);
		this.bgColor = style.getPropertyValue("--background-primary").trim();
		this.borderColor = style
			.getPropertyValue("--background-modifier-border")
			.trim();
	}

	render(hexNotes: Map<string, HexNoteData>, gutter: number): void {
		if (!this.canvasEl || !this.ctx) return;
		this.gutter = gutter;
		const { orientation, stagger, hexSize: radius, cols, rows } = this.params;
		const bbox = gridBoundingBox(cols, rows, orientation, radius, stagger);
		this.totalSize = {
			width: bbox.width + gutter,
			height: bbox.height + gutter,
		};
		this.canvasEl.width = this.totalSize.width;
		this.canvasEl.height = this.totalSize.height;
		this.canvasEl.style.width = `${this.totalSize.width}px`;
		this.canvasEl.style.height = `${this.totalSize.height}px`;

		this.ctx.lineWidth = 1;
		this.ctx.strokeStyle = this.borderColor;
		for (let r = 0; r < rows; r++) {
			for (let q = 0; q < cols; q++) {
				const color = resolveHexColor(
					hexNotes.get(hexKey(q, r)),
					this.params.palette,
				);
				this.hexColors.set(hexKey(q, r), color);
				this.drawHex(q, r, color);
			}
		}
	}

	/**
	 * Re-derives one hex's color from its current note data — or, if `note` is undefined (an
	 * undo deleted the hex's last configured field's note), resets it back to an unconfigured
	 * hex's default color. Repainting the same hex's path is enough on its own; no need to
	 * clear first, since the hex's shape/position never changes.
	 */
	updateHex(q: number, r: number, note: HexNoteData | undefined): void {
		const color = resolveHexColor(note, this.params.palette);
		this.hexColors.set(hexKey(q, r), color);
		this.drawHex(q, r, color);
	}

	/**
	 * Shows/hides terrain colors only — hexes stay in place and clickable either way, since
	 * hit-testing is math against the grid, not against what's painted.
	 */
	setVisible(visible: boolean): void {
		if (this.visible === visible) return;
		this.visible = visible;
		const { cols, rows } = this.params;
		for (let r = 0; r < rows; r++) {
			for (let q = 0; q < cols; q++) {
				this.drawHex(q, r, this.hexColors.get(hexKey(q, r)) ?? "");
			}
		}
	}

	get isVisible(): boolean {
		return this.visible;
	}

	/** Client-space point -> "world" point (pre-gutter, pre-pan/zoom-transform) — the same
	 *  coordinate space hexCenter()/hexNeighbors() etc. work in. Derives the current effective
	 *  scale from the canvas's own rendered size rather than reading PanZoom's private state,
	 *  so TerrainLayer stays decoupled from it exactly as the DOM layers were. */
	toWorld(clientX: number, clientY: number): { x: number; y: number } | null {
		if (!this.canvasEl) return null;
		const rect = this.canvasEl.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return null;
		const scale = rect.width / this.totalSize.width;
		return {
			x: (clientX - rect.left) / scale - this.gutter,
			y: (clientY - rect.top) / scale - this.gutter,
		};
	}

	/** The (q, r) hex under a client-space point, or null if it's outside the grid entirely —
	 *  the canvas replacement for `elementFromPoint(...).closest(".hexcrawl-hex")`. */
	hexAt(clientX: number, clientY: number): HexCoord | null {
		const world = this.toWorld(clientX, clientY);
		if (!world) return null;
		return this.nearestHex(world.x, world.y);
	}

	private drawHex(q: number, r: number, color: string): void {
		if (!this.ctx) return;
		const { orientation, stagger, hexSize: radius } = this.params;
		const center = hexCenter(q, r, orientation, radius, stagger);
		const cx = this.gutter + center.cx;
		const cy = this.gutter + center.cy;
		const verts = hexVertices(cx, cy, orientation, radius);
		this.ctx.beginPath();
		this.ctx.moveTo(verts[0].cx, verts[0].cy);
		for (let i = 1; i < verts.length; i++)
			this.ctx.lineTo(verts[i].cx, verts[i].cy);
		this.ctx.closePath();
		this.ctx.fillStyle = this.visible && color ? color : this.bgColor;
		this.ctx.fill();
		this.ctx.stroke();
	}

	/**
	 * Guesses the nearest row/col from pixel position, then confirms against actual neighbor
	 * centers — hex grids don't invert hexCenter in closed form across both orientations and
	 * staggers, but the nearest hex center is always the true hit (hex centers' Voronoi cells
	 * are exactly the hexes themselves), so a small neighborhood search is exact, not approximate.
	 */
	private nearestHex(worldX: number, worldY: number): HexCoord | null {
		const { orientation, stagger, hexSize: radius, cols, rows } = this.params;
		const { w, h } = hexSize(radius, orientation);
		let guessQ: number;
		let guessR: number;
		if (orientation === "flat") {
			guessQ = Math.round((worldX - radius) / (1.5 * radius));
			guessR = Math.round((worldY - h / 2) / h);
		} else {
			guessQ = Math.round((worldX - w / 2) / w);
			guessR = Math.round((worldY - radius) / (1.5 * radius));
		}

		let best: HexCoord | null = null;
		let bestDist = Infinity;
		for (let dr = -1; dr <= 1; dr++) {
			for (let dq = -1; dq <= 1; dq++) {
				const q = guessQ + dq;
				const r = guessR + dr;
				if (q < 0 || q >= cols || r < 0 || r >= rows) continue;
				const c = hexCenter(q, r, orientation, radius, stagger);
				const dist = (c.cx - worldX) ** 2 + (c.cy - worldY) ** 2;
				if (dist < bestDist) {
					bestDist = dist;
					best = { q, r };
				}
			}
		}
		return best;
	}
}
