import { App, MarkdownView, Notice, TFile } from "obsidian";
import { getFileInfo, trashFile } from "./actions";
import { NoteSync, fingerprint } from "./notes";

interface Entry {
	id: string;
	name: string;
	sha256Checksum?: string;
	version?: string;
	mimeType?: string;
}

interface Verified {
	id: string;
	version: string;
	remoteHash: string;
	localHash: string;
	ctime: number;
	mtime: number;
}

function validEntry(entry: Entry) {
	return entry && /^[A-Za-z0-9_-]+$/.test(entry.id) && typeof entry.version === "string" &&
		/^\d+$/.test(entry.version) && !!entry.sha256Checksum && /^[a-f0-9]{64}$/.test(entry.sha256Checksum) &&
		!!entry.mimeType && !entry.mimeType.startsWith("application/vnd.google-apps.");
}

// Device-local only. A copied plugin folder never carries deletion authority.
export class Deletions {
	private readonly pending: Map<string, Verified>;
	private readonly prefix: string;
	private readonly checked = new WeakMap<TFile, string>();
	private readonly remoteTrash = new WeakSet<TFile>();

	constructor(private app: App, private notes: NoteSync, readonly folder: string) {
		this.prefix = "gdrive-trash-v1:" + JSON.stringify([app.vault.getName(), folder]) + ":";
		this.pending = new Map(JSON.parse(localStorage.getItem(this.prefix + "pending") || "[]"));
	}

	private save() {
		localStorage.setItem(this.prefix + "pending", JSON.stringify([...this.pending]));
	}

	private baseline(path: string): Verified | null {
		return JSON.parse(localStorage.getItem(this.prefix + "file:" + path) || "null");
	}

	invalidate(file: TFile, path = file.path) {
		this.checked.delete(file);
		localStorage.removeItem(this.prefix + "file:" + path);
		if (this.pending.delete(path)) this.save();
	}

	waiting(path: string) {
		return this.pending.has(path);
	}

	deleted(file: TFile, eligible: boolean) {
		const path = file.path;
		const known = this.baseline(path);
		const echoed = this.remoteTrash.delete(file);
		this.invalidate(file);
		if (echoed || !eligible || !known || this.notes.protectedPath(path) ||
			known.ctime !== file.stat.ctime || known.mtime !== file.stat.mtime) return;
		this.pending.set(path, known);
		this.save();
	}

	private matches(info: any, path: string, known: Verified) {
		return validEntry(info) && info.id === known.id && info.name === path &&
			info.sha256Checksum === known.remoteHash && info.parents?.length === 1 &&
			info.parents[0] === this.folder && info.id !== this.folder;
	}

	private async send(token: string, path: string, known: Verified, entry?: Entry) {
		if (!entry || entry.id !== known.id || !validEntry(entry) || entry.version !== known.version ||
			entry.sha256Checksum !== known.remoteHash || this.app.vault.getAbstractFileByPath(path)) return;
		const info = (await getFileInfo(token, known.id)).json;
		if (!this.matches(info, path, known) || info.trashed !== false || info.version !== known.version ||
			this.pending.get(path) !== known || this.app.vault.getAbstractFileByPath(path) ||
			this.notes.protectedPath(path)) return;
		await trashFile(token, known.id, known.remoteHash, known.version);
	}

	// Learn only from a complete, unambiguous live listing. Never infer a
	// deletion from a missing name, a lastSync header or an attachment marker.
	async reconcile(token: string, entries: Entry[], files: TFile[], excluded: (path: string) => boolean) {
		const unique = new Map<string, Entry | undefined>();
		for (const entry of entries) unique.set(entry.name, unique.has(entry.name) ? undefined : entry);
		// An unmounted folder can look like a burst of user deletions.
		// Keep Drive authoritative in this case and let the next listing restore the files.
		if (this.pending.size >= 5) {
			new Notice("Skipped a batch of " + this.pending.size + " deletions. Drive copies will be kept.");
			this.pending.clear();
			this.save();
		}
		for (const [path, known] of [...this.pending]) {
			if (!excluded(path)) await this.send(token, path, known, unique.get(path));
			if (this.pending.get(path) === known) {
				this.pending.delete(path);
				this.save();
			}
		}
		for (const file of files) {
			const path = file.path;
			if (excluded(path) || !file.stat || this.notes.protectedPath(path)) continue;
			const entry = unique.get(path);
			if (entry && validEntry(entry)) {
				try {
					await this.learn(file, entry);
				} catch {
					// A file can disappear or become unreadable while we scan the vault.
					this.invalidate(file);
				}
			} else if (unique.has(path)) {
				this.invalidate(file);
			} else {
				const known = this.baseline(path);
				if (known && !entries.some(item => item.id === known.id)) {
					await this.receive(token, file, path, known);
				}
			}
		}
	}

	private async learn(file: TFile, entry: Entry) {
		const path = file.path;
		const { ctime, mtime } = file.stat;
		const signature = JSON.stringify([path, entry.id, entry.version, entry.sha256Checksum, ctime, mtime]);
		if (this.checked.get(file) === signature) return;
		const previous = this.baseline(path);
		if (previous && previous.id === entry.id && previous.version === entry.version &&
			previous.remoteHash === entry.sha256Checksum && previous.ctime === ctime && previous.mtime === mtime) {
			this.checked.set(file, signature);
			return;
		}
		const hash = await fingerprint(await this.app.vault.readBinary(file));
		if (this.app.vault.getAbstractFileByPath(path) !== file || file.path !== path ||
			file.stat.ctime !== ctime || file.stat.mtime !== mtime || this.notes.protectedPath(path)) return;
		const remoteHash = entry.sha256Checksum!;
		if (hash === remoteHash || this.notes.matchesUpload(path, entry.id, hash, remoteHash)) {
			const record: Verified = { id: entry.id, version: entry.version!, remoteHash, localHash: hash, ctime, mtime };
			localStorage.setItem(this.prefix + "file:" + path, JSON.stringify(record));
		} else {
			this.invalidate(file);
		}
		this.checked.set(file, signature);
	}

	private busy(file: TFile, path: string, known: Verified) {
		return this.notes.protectedPath(path) || file.path !== path ||
			this.app.vault.getAbstractFileByPath(path) !== file ||
			file.stat.ctime !== known.ctime || file.stat.mtime !== known.mtime ||
			this.app.workspace.getActiveFile() === file || this.app.workspace.activeEditor?.file === file ||
			this.app.workspace.getLeavesOfType("markdown").some(({view}) => view instanceof MarkdownView && view.file === file);
	}

	private async receive(token: string, file: TFile, path: string, known: Verified) {
		if (this.busy(file, path, known) || !/^[A-Za-z0-9_-]+$/.test(known.id)) return;
		let info;
		try {
			info = (await getFileInfo(token, known.id)).json;
		} catch {
			// Lost access, expired trash, or connection failure proves nothing.
			return;
		}
		if (!this.matches(info, path, known) || info.trashed !== true || info.explicitlyTrashed !== true ||
			info.appProperties?.obsidianDeletedHash !== known.remoteHash ||
			info.appProperties?.obsidianDeletedVersion !== known.version) return;
		if (this.busy(file, path, known)) return;
		const hash = await fingerprint(await this.app.vault.readBinary(file));
		if (hash !== known.localHash || this.busy(file, path, known) ||
			JSON.stringify(this.baseline(path)) !== JSON.stringify(known)) return;
		this.remoteTrash.add(file);
		try {
			await this.app.vault.trash(file, false);
			new Notice("Moved synced deletion to vault trash: " + path);
		} catch (error) {
			this.remoteTrash.delete(file);
			throw error;
		}
	}
}
