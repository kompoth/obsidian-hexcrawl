import { App, normalizePath, setIcon, TFile, TFolder } from "obsidian";
import type { HexcrawlBlockParams, TokenData } from "../types";
import { loadTokens, resolveTokenImageSrc } from "../dataLoaders";
import { uniqueFileName } from "../naming";
import { TokensLayer } from "./TokensLayer";
import {
	addDrawerPreviewImage,
	createDrawerItem,
	renderDrawerEmpty,
} from "./Toolbar";
import type { UndoManager } from "./UndoManager";

/** Idle, or armed to place a specific token (new or existing) on the next hex clicked. */
export type TokensToolState =
	{ mode: "idle" } | { mode: "placing"; token: TokenData };

/** Owns the tokens list and the Token tool's own drawer/click state machine; delegates rendering
 *  and always-on dragging to its own TokensLayer. */
export class TokensTool {
	private layer: TokensLayer;
	private tokensFolder: TFolder | null = null;
	private tokensList: TokenData[] = [];
	private state: TokensToolState = { mode: "idle" };
	private gutter = 0;

	constructor(
		private app: App,
		private params: HexcrawlBlockParams,
		private refreshDrawer: () => void,
		private undoManager: UndoManager,
	) {
		this.layer = new TokensLayer(
			app,
			params,
			(token) => void this.app.workspace.getLeaf(true).openFile(token.file),
			(token, toQ, toR) => void this.setPosition(token, toQ, toR),
			(token) => void this.setPosition(token, undefined, undefined),
		);
	}

	load(folder: TFolder | null): void {
		this.tokensFolder = folder;
		this.tokensList = folder ? loadTokens(this.app, folder) : [];
	}

	mount(
		viewportEl: HTMLElement,
		gutter: number,
		totalSize: { width: number; height: number },
	): void {
		this.gutter = gutter;
		this.layer.mount(viewportEl, totalSize);
		this.render();
	}

	setVisible(visible: boolean): void {
		this.layer.setVisible(visible);
	}

	get isVisible(): boolean {
		return this.layer.isVisible;
	}

	/** Set when the drawer's Eraser is selected and the Token tool is active — a non-drag drop
	 *  on a token then unplaces it instead of opening its note. */
	setEraseEnabled(enabled: boolean): void {
		this.layer.setEraseEnabled(enabled);
	}

	/** Abandons placement mode without undoing anything already applied. */
	reset(): void {
		const hadState = this.state.mode !== "idle";
		this.state = { mode: "idle" };
		if (hadState) this.refreshDrawer();
	}

	render(): void {
		this.layer.render(this.tokensList, this.gutter);
	}

	/** Only meaningful while armed to place a token — any other click is ignored. */
	handleClick(hit: Element): void {
		if (this.state.mode !== "placing") return;
		const hexEl = hit.closest(".hexcrawl-hex");
		if (!(hexEl instanceof HTMLElement)) return;
		const q = Number(hexEl.getAttribute("data-q"));
		const r = Number(hexEl.getAttribute("data-r"));
		if (!Number.isInteger(q) || !Number.isInteger(r)) return;
		const token = this.state.token;
		this.state = { mode: "idle" };
		void this.setPosition(token, q, r);
		this.refreshDrawer();
	}

	/** Live TFile for the token whose note currently lives at `notePath` — used by the generic
	 *  (no active tool) click-to-open handler. */
	findFile(notePath: string): TFile | undefined {
		return this.tokensList.find((t) => t.file.path === notePath)?.file;
	}

	populateDrawer(scrollEl: HTMLElement): void {
		if (!this.tokensFolder) {
			renderDrawerEmpty(scrollEl, "No tokens folder configured");
			return;
		}

		const { previewEl } = createDrawerItem(scrollEl, "New Token", () => {
			void this.createToken();
		});
		setIcon(previewEl, "plus");

		if (this.tokensList.length === 0) {
			renderDrawerEmpty(scrollEl, "Click a token to place it...");
			return;
		}

		for (const token of this.tokensList) {
			const { previewEl: tokenPreview } = createDrawerItem(
				scrollEl,
				token.name,
				() => {
					this.state = { mode: "placing", token };
					this.refreshDrawer();
				},
			);
			if (token.image) {
				void resolveTokenImageSrc(this.app, token.image).then((src) => {
					if (src) addDrawerPreviewImage(tokenPreview, src, token.name);
				});
			}
		}
	}

	private nextDefaultTokenName(): string {
		const existing = new Set(this.tokensList.map((t) => t.name));
		let n = this.tokensList.length + 1;
		while (existing.has(`Token ${n}`)) n++;
		return `Token ${n}`;
	}

	/** Creates a new, unplaced token note (empty — the user sets token-image themselves) and
	 *  arms placement for it, as one undo step (undo trashes it, redo recreates it). */
	private async createToken(): Promise<void> {
		const folder = this.tokensFolder;
		if (!folder) return;
		const fileName = uniqueFileName(
			this.nextDefaultTokenName(),
			(candidate) =>
				!!this.app.vault.getAbstractFileByPath(
					normalizePath(`${folder.path}/${candidate}.md`),
				),
		);
		const originalPath = normalizePath(`${folder.path}/${fileName}.md`);
		const file = await this.app.vault.create(originalPath, "");
		const token: TokenData = { file, name: file.basename };
		this.tokensList.push(token);
		this.undoManager.push({
			undo: async () => {
				await this.app.fileManager.trashFile(token.file);
				this.tokensList = this.tokensList.filter((t) => t !== token);
				if (this.state.mode === "placing" && this.state.token === token)
					this.state = { mode: "idle" };
				this.render();
				this.refreshDrawer();
			},
			redo: async () => {
				token.file = await this.app.vault.create(originalPath, "");
				this.tokensList.push(token);
				this.render();
				this.refreshDrawer();
			},
		});
		this.state = { mode: "placing", token };
		this.refreshDrawer();
	}

	private async writeTokenPosition(
		file: TFile,
		q: number | undefined,
		r: number | undefined,
	): Promise<void> {
		await this.app.fileManager.processFrontMatter(
			file,
			(fm: Record<string, unknown>) => {
				if (q === undefined || r === undefined) {
					delete fm["hex-q"];
					delete fm["hex-r"];
				} else {
					fm["hex-q"] = q;
					fm["hex-r"] = r;
				}
			},
		);
	}

	/** Sets, moves, or clears (q/r both undefined) a token's position, as a single undo step —
	 *  shared by placement, drag-to-move, and the Eraser's unplace. */
	private async setPosition(
		token: TokenData,
		q: number | undefined,
		r: number | undefined,
	): Promise<void> {
		const prevQ = token.q;
		const prevR = token.r;
		if (prevQ === q && prevR === r) return;
		await this.writeTokenPosition(token.file, q, r);
		token.q = q;
		token.r = r;
		this.undoManager.push({
			undo: async () => {
				await this.writeTokenPosition(token.file, prevQ, prevR);
				token.q = prevQ;
				token.r = prevR;
				this.render();
				this.refreshDrawer();
			},
			redo: async () => {
				await this.writeTokenPosition(token.file, q, r);
				token.q = q;
				token.r = r;
				this.render();
				this.refreshDrawer();
			},
		});
		this.render();
		this.refreshDrawer();
	}
}
