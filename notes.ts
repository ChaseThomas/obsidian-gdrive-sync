import { App, MarkdownView, Notice, TFile } from "obsidian";
import { getFile, getFileInfo, modifyFile, uploadFile } from "./actions";

interface RemoteNote {
	id: string;
	name: string;
	modifiedTime: string;
}

interface PendingEdit {
	base?: RemoteNote;
	createdId?: string;
	conflict?: boolean;
}

const cancelled = new Error("The note changed during download");

function stampedCopy(text: string) {
	const stamp = "lastSync: " + new Date().toString();
	const header = text.match(/^---\r?\n([\s\S]*?)^---[ \t]*\r?$/m);
	if (!header || header.index !== 0) return "---\n" + stamp + "\n---\n" + text;
	const updated = /^lastSync:.*$/m.test(header[0])
		? header[0].replace(/^lastSync:.*$/m, stamp)
		: header[0].replace(/^---\r?\n/, "---\n" + stamp + "\n");
	return updated + text.slice(header[0].length);
}

// The vault holds the actual text. Persist only the paths awaiting upload
// and their Drive versions, so suspending the mobile app cannot mark them clean.
export class NoteSync {
	private readonly key: string;
	private readonly edits: Map<string, PendingEdit>;
	private readonly expectedWrites = new Map<string, string>();
	private readonly uploading = new Set<string>();
	private readonly retryAfter = new Map<string, number>();
	private readonly revisions = new Map<string, number>();

	constructor(private app: App) {
		this.key = "gdrive-sync:" + app.vault.getName() + ":pending";
		this.edits = new Map(JSON.parse(localStorage.getItem(this.key) || "[]"));
	}

	private save() {
		localStorage.setItem(this.key, JSON.stringify([...this.edits]));
	}

	private matchesEditor(file: TFile, text: string) {
		const active = this.app.workspace.activeEditor;
		if (active?.file === file && active.editor && active.editor.getValue() !== text) return false;
		return this.app.workspace.getLeavesOfType("markdown").every(({ view }) => {
			return !(view instanceof MarkdownView) || view.file !== file || view.editor.getValue() === text;
		});
	}

	protectedPath(path: string) {
		return this.edits.has(path) || this.uploading.has(path);
	}

	changed(path: string, base?: RemoteNote) {
		this.revisions.set(path, (this.revisions.get(path) || 0) + 1);
		this.retryAfter.set(path, Date.now() + 2500);
		if (this.edits.has(path)) return;
		this.edits.set(path, { base: base && { ...base } });
		this.save();
	}

	async saved(file: TFile, base?: RemoteNote) {
		const expected = this.expectedWrites.get(file.path);
		if (expected !== undefined && await this.app.vault.read(file) === expected) return;
		this.changed(file.path, base);
	}

	editorChanged(file: TFile, value: string, base?: RemoteNote) {
		if (this.expectedWrites.get(file.path) !== value) this.changed(file.path, base);
	}

	rename(from: string, to: string) {
		const edit = this.edits.get(from);
		if (!edit) return;
		this.edits.delete(from);
		this.edits.set(to, edit);
		this.save();
	}

	next() {
		for (const [path, edit] of this.edits) {
			if (edit.conflict || this.uploading.has(path)) continue;
			if ((this.retryAfter.get(path) || 0) > Date.now()) continue;
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) return file;
		}
	}

	async upload(file: TFile, token: string, folder: string, remote?: RemoteNote, manual = false) {
		const path = file.path;
		if (this.uploading.has(path)) return;
		if (!this.edits.has(path)) this.changed(path, remote);
		const edit = this.edits.get(path)!;
		// The cached list may predate a disconnect or another device's edit.
		if (!manual && remote && !edit.conflict && !edit.createdId) {
			this.uploading.add(path);
			try {
				const latest = await getFileInfo(token, remote.id);
				remote = latest.json;
			} catch (error) {
				this.retryAfter.set(path, Date.now() + 5000);
				throw error;
			} finally {
				this.uploading.delete(path);
			}
		}
		const ownCreation = edit.createdId && (!remote || remote.id === edit.createdId);
		if (!manual && !ownCreation && (edit.conflict || (remote && remote.name !== path) || edit.base?.id !== remote?.id ||
			edit.base?.modifiedTime !== remote?.modifiedTime)) {
			if (!edit.conflict) new Notice("Both copies may have changed. Kept local edits and paused sync for " + path);
			edit.conflict = true;
			this.save();
			return;
		}
		this.uploading.add(path);
		const revision = this.revisions.get(path);
		try {
			const text = await this.app.vault.read(file);
			if (!this.matchesEditor(file, text) || file.path !== path) {
				this.retryAfter.set(path, Date.now() + 1000);
				return;
			}
			// Never write upload metadata back into a live editor.
			const bytes = new TextEncoder().encode(stampedCopy(text)).buffer;
			let id = remote?.id || edit.createdId;
			if (!id) {
				id = await uploadFile(token, path, null, folder);
				if (!id) throw Error("Drive did not confirm file creation");
				edit.createdId = id;
				this.save();
			}
			const result = await modifyFile(token, id, bytes);
			if (result?.json?.id !== id || !result.json.modifiedTime) throw Error("Drive did not confirm the upload");
			const confirmed = { id: result.json.id, name: path, modifiedTime: result.json.modifiedTime };
			delete edit.createdId;
			edit.base = confirmed;
			edit.conflict = false;
			localStorage.setItem(this.key + ":" + path, confirmed.modifiedTime);
			const current = await this.app.vault.read(file);
			if (file.path === path && revision === this.revisions.get(path) &&
				current === text && this.matchesEditor(file, text)) {
				this.edits.delete(path);
				this.retryAfter.delete(path);
			}
			this.save();
			return confirmed;
		} catch (error) {
			this.retryAfter.set(path, Date.now() + 5000);
			throw error;
		} finally {
			this.uploading.delete(path);
		}
	}

	async download(file: TFile, token: string, remote: RemoteNote, forced: boolean) {
		const path = file.path;
		if (this.protectedPath(path)) return false;
		const revision = this.revisions.get(path);
		const before = await this.app.vault.read(file);
		if (this.protectedPath(path) || !this.matchesEditor(file, before)) return false;
		const confirmed = localStorage.getItem(this.key + ":" + path);
		const stamp = before.match(/^lastSync:\s*(.+)$/m)?.[1];
		const newer = confirmed
			? Date.parse(remote.modifiedTime) > Date.parse(confirmed)
			: stamp && Date.parse(remote.modifiedTime) > Date.parse(stamp) + 3000;
		if (!forced && !newer) return false;
		const [name, bytes] = await getFile(token, remote.id);
		if (name !== path) return false;
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		try {
			await this.app.vault.process(file, current => {
				if (current !== before || file.path !== path || this.protectedPath(path) ||
					revision !== this.revisions.get(path) || !this.matchesEditor(file, current)) {
					throw cancelled;
				}
				this.expectedWrites.set(path, text);
				return text;
			});
			localStorage.setItem(this.key + ":" + path, remote.modifiedTime);
			return true;
		} catch (error) {
			if (error !== cancelled) throw error;
			return false;
		} finally {
			this.expectedWrites.delete(path);
		}
	}
}
