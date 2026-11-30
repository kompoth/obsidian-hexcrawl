import type { HexcrawlBlockParams } from "../types";
import { hexCenter, hexSize } from "./hexGeometry";

/**
 * The single "you'd drop here" outline shared by every drag gesture (icon/GM-icon move, token
 * move, path-point drag) — there's no per-hex element to toggle a class on anymore now that
 * TerrainLayer paints onto a canvas, so one repositioned element stands in for all of them.
 */
export class HexHighlight {
	private el: HTMLElement | null = null;

	constructor(private params: HexcrawlBlockParams) {}

	/** Mounted last, after every other layer, so the outline always paints on top while dragging. */
	mount(viewportEl: HTMLElement): void {
		this.el = viewportEl.createDiv({
			cls: [
				"hexcrawl-hex-highlight",
				`hexcrawl-hex-${this.params.orientation}`,
				"hexcrawl-hex-drop-target",
			],
		});
		this.el.hidden = true;
	}

	show(q: number, r: number, gutter: number): void {
		if (!this.el) return;
		const { orientation, stagger, hexSize: radius } = this.params;
		const center = hexCenter(q, r, orientation, radius, stagger);
		const { w, h } = hexSize(radius, orientation);
		this.el.style.width = `${w}px`;
		this.el.style.height = `${h}px`;
		this.el.style.left = `${gutter + center.cx - w / 2}px`;
		this.el.style.top = `${gutter + center.cy - h / 2}px`;
		this.el.hidden = false;
	}

	hide(): void {
		if (this.el) this.el.hidden = true;
	}
}
