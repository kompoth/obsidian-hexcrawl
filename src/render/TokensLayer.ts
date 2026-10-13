import { App } from "obsidian";
import type { HexcrawlBlockParams, TokenData } from "../types";
import { hexCenter, hexKey, hexSize } from "./hexGeometry";
import { resolveTokenImageSrc } from "../dataLoaders";

const TOKEN_SCALE = 0.8;
/** Floor on how far a stacked token's diameter shrinks, as a fraction of the single-token size. */
const MIN_TOKEN_SCALE = 0.4;
const DRAG_THRESHOLD = 5;

export type TokenOpenHandler = (token: TokenData) => void;
export type TokenMoveHandler = (
	token: TokenData,
	toQ: number,
	toR: number,
) => void;
export type TokenEraseHandler = (token: TokenData) => void;

/**
 * Tokens — draggable, user-supplied images placed on a hex, rendered above every other layer.
 * Unlike IconsLayer/GmIconsLayer, a token is always draggable (no Move-mode gating): dropping it
 * without moving opens its note, dropping it on another hex moves it, and dropping it without
 * moving while Eraser is selected unplaces it instead.
 */
export class TokensLayer {
	private el: HTMLElement | null = null;
	private visible = true;
	private eraseEnabled = false;

	constructor(
		private app: App,
		private params: HexcrawlBlockParams,
		private onOpen: TokenOpenHandler,
		private onMove: TokenMoveHandler,
		private onErase: TokenEraseHandler,
	) {}

	/** See IconsLayer.mount for why `totalSize` must be set explicitly. */
	mount(
		viewportEl: HTMLElement,
		totalSize: { width: number; height: number },
	): void {
		this.el = viewportEl.createDiv({
			cls: ["hexcrawl-layer", "hexcrawl-layer-tokens"],
		});
		this.el.style.width = `${totalSize.width}px`;
		this.el.style.height = `${totalSize.height}px`;
		this.el.style.display = this.visible ? "" : "none";
	}

	setVisible(visible: boolean): void {
		this.visible = visible;
		if (this.el) this.el.style.display = visible ? "" : "none";
	}

	get isVisible(): boolean {
		return this.visible;
	}

	/** Toggles what a non-drag drop on a token does — set by the Token tool's drawer Eraser. */
	setEraseEnabled(enabled: boolean): void {
		this.eraseEnabled = enabled;
	}

	/** Full re-render from the current token list — tokens are a flat note list, not one per
	 *  grid cell, so (like PathLayer/BorderLayer) there's no incremental per-hex patch to make. */
	render(tokens: TokenData[], gutter: number): void {
		const el = this.el;
		if (!el) return;
		el.empty();

		const { orientation, stagger, hexSize: radius } = this.params;
		const { w: hexW, h: hexH } = hexSize(radius, orientation);

		const groups = new Map<string, TokenData[]>();
		for (const token of tokens) {
			if (token.q === undefined || token.r === undefined) continue;
			const key = hexKey(token.q, token.r);
			const group = groups.get(key);
			if (group) group.push(token);
			else groups.set(key, [token]);
		}

		for (const group of groups.values()) {
			const { q, r } = group[0];
			const center = hexCenter(
				q as number,
				r as number,
				orientation,
				radius,
				stagger,
			);
			this.layoutGroup(
				el,
				group,
				gutter + center.cx,
				gutter + center.cy,
				hexW,
				hexH,
			);
		}
	}

	/** Arranges a hex's stacked tokens in a compact centered grid, shrinking each token's
	 *  diameter as the stack grows so it still fits inside the hex. */
	private layoutGroup(
		container: HTMLElement,
		group: TokenData[],
		cx: number,
		cy: number,
		hexW: number,
		hexH: number,
	): void {
		const n = group.length;
		const cols = Math.ceil(Math.sqrt(n));
		const rows = Math.ceil(n / cols);
		const baseDiameter = Math.min(hexW, hexH) * TOKEN_SCALE;
		const diameter = Math.max(
			baseDiameter / Math.max(cols, rows),
			baseDiameter * MIN_TOKEN_SCALE,
		);
		const gridW = cols * diameter;
		const gridH = rows * diameter;

		group.forEach((token, i) => {
			const col = i % cols;
			const row = Math.floor(i / cols);
			const x = cx - gridW / 2 + diameter * col + diameter / 2;
			const y = cy - gridH / 2 + diameter * row + diameter / 2;
			this.placeToken(container, token, x, y, diameter);
		});
	}

	/** .hexcrawl-token carries the placeholder background by default; an <img> is layered on
	 *  top once (and only if) its token-image resolves, leaving the placeholder as a fallback. */
	private placeToken(
		container: HTMLElement,
		token: TokenData,
		cx: number,
		cy: number,
		diameter: number,
	): void {
		const tokenEl = container.createDiv({
			cls: "hexcrawl-token",
			attr: { role: "img", "aria-label": token.name, tabindex: "-1" },
		});
		tokenEl.style.width = `${diameter}px`;
		tokenEl.style.height = `${diameter}px`;
		tokenEl.style.left = `${cx - diameter / 2}px`;
		tokenEl.style.top = `${cy - diameter / 2}px`;
		this.attachDrag(tokenEl, token);

		if (token.image) {
			void resolveTokenImageSrc(this.app, token.image).then((src) => {
				if (!src || !tokenEl.isConnected) return;
				const imgEl = tokenEl.createEl("img");
				imgEl.src = src;
				imgEl.alt = token.name;
				imgEl.draggable = false;
				imgEl.addEventListener("dragstart", (e) => e.preventDefault());
			});
		}
	}

	/**
	 * Always-on drag: dropping without having moved opens the token's note, or unplaces it
	 * instead if Eraser is selected; dropping on a different hex moves it there.
	 */
	private attachDrag(tokenEl: HTMLElement, token: TokenData): void {
		tokenEl.addEventListener("pointerdown", (e: PointerEvent) => {
			if (e.button !== 0) return;
			e.stopPropagation();
			e.preventDefault();
			tokenEl.setPointerCapture(e.pointerId);
			tokenEl.addClass("is-dragging");
			const startX = e.clientX;
			const startY = e.clientY;
			let moved = false;
			let hoverHex: HTMLElement | null = null;

			const highlight = (ev: PointerEvent) => {
				const hit = document.elementFromPoint(ev.clientX, ev.clientY);
				const hexEl = hit?.closest(".hexcrawl-hex");
				const next = hexEl instanceof HTMLElement ? hexEl : null;
				if (next !== hoverHex) {
					hoverHex?.removeClass("hexcrawl-hex-drop-target");
					hoverHex = next;
					hoverHex?.addClass("hexcrawl-hex-drop-target");
				}
				return hoverHex;
			};

			const onMove = (ev: PointerEvent) => {
				if (
					!moved &&
					Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) >
						DRAG_THRESHOLD
				)
					moved = true;
				if (moved) highlight(ev);
			};
			const onUp = (ev: PointerEvent) => {
				tokenEl.removeEventListener("pointermove", onMove);
				tokenEl.removeEventListener("pointerup", onUp);
				tokenEl.removeClass("is-dragging");
				const hexEl = moved ? highlight(ev) : null;
				hexEl?.removeClass("hexcrawl-hex-drop-target");

				if (!moved) {
					if (this.eraseEnabled) this.onErase(token);
					else this.onOpen(token);
					return;
				}
				if (!hexEl) return;
				const toQ = Number(hexEl.getAttribute("data-q"));
				const toR = Number(hexEl.getAttribute("data-r"));
				if (!Number.isInteger(toQ) || !Number.isInteger(toR)) return;
				if (toQ === token.q && toR === token.r) return;
				this.onMove(token, toQ, toR);
			};
			tokenEl.addEventListener("pointermove", onMove);
			tokenEl.addEventListener("pointerup", onUp);
		});
	}
}
