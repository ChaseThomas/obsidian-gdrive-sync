import { App, MarkdownView, Notice, TFile, moment } from "obsidian";
import { createNote, findNotesByPath, getFile, getFileInfo, modifyFile, reserveNoteId } from "./actions";

interface RemoteNote {
	id: string;
	name: string;
	modifiedTime: string;
}

interface PendingEdit {
	base?: RemoteNote;
	createdId?: string;
	independent?: boolean;
	creation?: { id: string; fingerprints: string[] };
	conflict?: boolean;
}

function noteContent(text: string) {
	return text.replace(/^---\r?\n([\s\S]*?)^---[ \t]*\r?$/m, (header, properties, offset) => {
		if (offset !== 0) return header;
		const remaining = properties.replace(/^lastSync:[^\r\n]*\r?\n/gm, "");
		return remaining.trim() ? "---\n" + remaining + "---" : "";
	}).replace(/^([ \t]*\r?\n)+/, "").trimEnd();
}

function extendsText(text: string, prefix: string) {
	return text.startsWith(prefix) && /^\s/.test(text.slice(prefix.length));
}

function appendDistinct(remote: string, local: string) {
	const cloud = noteContent(remote).replace(/\r\n/g, "\n");
	const device = noteContent(local).replace(/\r\n/g, "\n");
	if (!cloud) return device;
	if (("\n" + cloud + "\n").includes("\n" + device + "\n")) return cloud;
	if (extendsText(device, cloud)) return device;

	const cloudLines = cloud.split("\n");
	const deviceLines = device.split("\n");
	let start = 0;
	let end = deviceLines.length;
	while (start < end && start < cloudLines.length && deviceLines[start] === cloudLines[start]) start++;
	let cloudEnd = cloudLines.length;
	while (end > start && cloudEnd > start && deviceLines[end - 1] === cloudLines[cloudEnd - 1]) {
		end--;
		cloudEnd--;
	}
	const extra = deviceLines.slice(start, end).join("\n").trimEnd();
	if (!extra.trim() || ("\n" + cloud + "\n").includes("\n" + extra + "\n")) return cloud;
	return cloud + "\n\n## From another device\n\n" + extra;
}

export async function fingerprint(text: string | ArrayBuffer) {
	const bytes = await crypto.subtle.digest("SHA-256", typeof text === "string" ? new TextEncoder().encode(text) : text);
	return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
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
	private readonly handledDuplicates = new Map<string, string>();
	private readonly waitingForText = new Map<string, string | undefined>();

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

	// Uploaded notes include a generated lastSync header that can differ from disk.
	matchesUpload(path: string, id: string, local: string, remote: string) {
		return localStorage.getItem(this.key + ":upload:" + path) === JSON.stringify([id, local, remote]);
	}

	protectedPath(path: string) {
		return this.edits.has(path) || this.uploading.has(path);
	}

	changed(path: string, base?: RemoteNote) {
		this.waitingForText.delete(path);
		this.revisions.set(path, (this.revisions.get(path) || 0) + 1);
		this.retryAfter.set(path, Date.now() + 2500);
		if (this.edits.has(path)) return;
		const lastConfirmed = localStorage.getItem(this.key + ":" + path);
		const confirmedId = localStorage.getItem(this.key + ":id:" + path);
		const confirmed = base && lastConfirmed && (!confirmedId || confirmedId === base.id);
		this.edits.set(path, {
			base: confirmed ? { ...base, modifiedTime: lastConfirmed } : undefined,
		});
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

	created(file: TFile) {
		this.changed(file.path);
		const edit = this.edits.get(file.path)!;
		edit.base = undefined;
		edit.independent = true;
		edit.conflict = false;
		this.save();
	}

	forget(path: string) {
		this.revisions.set(path, (this.revisions.get(path) || 0) + 1);
		localStorage.removeItem(this.key + ":upload:" + path);
		this.waitingForText.delete(path);
		this.retryAfter.delete(path);
		this.handledDuplicates.delete(path);
		localStorage.removeItem(this.key + ":" + path);
		localStorage.removeItem(this.key + ":id:" + path);
		if (this.edits.delete(path)) this.save();
	}

	rename(from: string, to: string) {
		const edit = this.edits.get(from);
		if (!edit) return;
		this.edits.delete(from);
		this.edits.set(to, edit);
		this.save();
	}

	next(knownFiles: RemoteNote[], canSync: (file: TFile) => boolean) {
		for (const [path, edit] of this.edits) {
			if (edit.conflict || this.uploading.has(path)) continue;
			if (this.waitingForText.has(path) &&
				this.waitingForText.get(path) === knownFiles.find(entry => entry.name === path)?.modifiedTime) continue;
			if ((this.retryAfter.get(path) || 0) > Date.now()) continue;
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile && canSync(file)) return file;
		}
	}

	async isDailyNote(path: string) {
		const configPath = this.app.vault.configDir + "/daily-notes.json";
		let config: { folder?: string; format?: string } = {};
		if (await this.app.vault.adapter.exists(configPath)) {
			config = JSON.parse(await this.app.vault.adapter.read(configPath));
		}
		const folder = (config.folder || "").replace(/^\/+|\/+$/g, "");
		const prefix = folder ? folder + "/" : "";
		if (!path.startsWith(prefix) || !path.endsWith(".md")) return false;
		const name = path.slice(prefix.length, -3);
		const format = config.format || "YYYY-MM-DD";
		const date = moment(name, format, true);
		return date.isValid() && date.format(format) === name;
	}

	private duplicateSignature(matches: RemoteNote[]) {
		return matches.map(file => file.id + ":" + file.modifiedTime).sort().join("|");
	}

	async queueDuplicate(file: TFile, matches: RemoteNote[], manual: boolean) {
		const path = file.path;
		if (this.handledDuplicates.get(path) === this.duplicateSignature(matches)) return;
		if (!this.edits.has(path)) this.changed(path);
		const edit = this.edits.get(path)!;
		if (!await this.isDailyNote(path)) this.pause(path, edit, manual);
		else if (edit.conflict) {
			edit.conflict = false;
			this.save();
		}
	}

	private pause(path: string, edit: PendingEdit, manual: boolean) {
		if (!edit.conflict || manual) new Notice("Sync paused for " + path + ". Review both copies and merge any edits you want to keep.");
		edit.conflict = true;
		this.save();
	}

	private async readRemote(token: string, remote: RemoteNote) {
		const [name, bytes] = await getFile(token, remote.id);
		if (name !== remote.name) throw Error("The Drive note was renamed during sync");
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	}

	private async applyDownload(file: TFile, before: string, text: string, remote: RemoteNote, revision?: number,
		placeholder?: PendingEdit, keepQueued = false) {
		const path = remote.name;
		try {
			await this.app.vault.process(file, current => {
				if (current !== before || file.path !== path || revision !== this.revisions.get(path) ||
					!this.matchesEditor(file, current) || (placeholder
						? this.edits.get(path) !== placeholder
						: this.protectedPath(path))) throw cancelled;
				this.expectedWrites.set(path, text);
				return text;
			});
			localStorage.setItem(this.key + ":" + path, remote.modifiedTime);
			localStorage.setItem(this.key + ":id:" + path, remote.id);
			if (placeholder && !keepQueued && revision === this.revisions.get(path)) {
				this.edits.delete(path);
				this.retryAfter.delete(path);
				this.save();
			}
			return true;
		} catch (error) {
			if (error !== cancelled) throw error;
			return false;
		} finally {
			this.expectedWrites.delete(path);
		}
	}

	async upload(file: TFile, token: string, folder: string, remote?: RemoteNote, manual = false, duplicateCandidates?: RemoteNote[]) {
		const path = file.path;
		if (this.uploading.has(path)) return;
		if (!this.edits.has(path)) this.changed(path, remote);
		const edit = this.edits.get(path)!;
		this.uploading.add(path);
		const revision = this.revisions.get(path);
		try {
			let text = await this.app.vault.read(file);
			const local = noteContent(text);
			if (!this.matchesEditor(file, text) || file.path !== path) return;

			let duplicates: RemoteNote[] = [];
			if (edit.independent || !remote || edit.creation || edit.createdId || edit.conflict || duplicateCandidates?.length) {
				const matches = await findNotesByPath(token, folder, path);
				if (matches.length > 1) {
					if (!await this.isDailyNote(path)) {
						this.pause(path, edit, manual);
						return;
					}
					// All devices choose the same Drive entry. Keep the original copies
					// in Drive and synchronize the combined text through that entry.
					duplicates = matches.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
				}
				remote = matches[0];
			}

			if (remote) {
				const latest = (await getFileInfo(token, remote.id)).json;
				if (latest.name !== path || latest.trashed ||
					(latest.parents && !latest.parents.includes(folder))) {
					this.pause(path, edit, manual);
					return;
				}
				remote = latest;
			}

			// A blank note never publishes an empty copy. Keep it queued so a
			// later Drive copy can fill it, even if the local note is closed.
			if (!local && !duplicates.length) {
				const incoming = remote && await this.readRemote(token, remote);
				if (remote && incoming && noteContent(incoming)) {
					await this.applyDownload(file, text, incoming, remote, revision, edit);
				} else if (revision === this.revisions.get(path)) {
					this.waitingForText.set(path, remote?.modifiedTime);
				}
				return;
			}

			if (file.path !== path || revision !== this.revisions.get(path)) return;
			let outgoing = stampedCopy(text);
			let confirmed: RemoteNote;
			if (!remote) {
				if (edit.base || edit.createdId) {
					this.pause(path, edit, manual);
					return;
				}
				if (!edit.creation) {
					edit.creation = { id: await reserveNoteId(token), fingerprints: [] };
					this.save();
				}
				// Save the ID and the first payload's fingerprint before Drive can commit them.
				// After a lost reply, a different Drive body cannot be mistaken for ours.
				const contentFingerprint = await fingerprint(local);
				if (!edit.creation.fingerprints.includes(contentFingerprint)) {
					edit.creation.fingerprints.push(contentFingerprint);
					this.save();
				}
				const response = await createNote(token, folder, path, edit.creation.id, outgoing);
				if (response.status === 409) {
					this.retryAfter.set(path, Date.now() + 1000);
					return;
				}
				if (response.status >= 300 || response.json?.id !== edit.creation.id ||
					!response.json.modifiedTime) throw Error("Drive did not confirm note creation");
				confirmed = { id: edit.creation.id, name: path, modifiedTime: response.json.modifiedTime };
			} else {
				const sameBase = !duplicates.length && !edit.independent && !edit.conflict &&
					edit.base?.id === remote.id && edit.base.modifiedTime === remote.modifiedTime;
				if (!sameBase) {
					const cloudText = await this.readRemote(token, remote);
					const incoming = noteContent(cloudText);
					const sameContent = incoming === local;
					const interruptedCreation = edit.creation?.id === remote.id &&
						edit.creation.fingerprints.includes(await fingerprint(incoming));
					if (!duplicates.length && (sameContent || interruptedCreation)) {
						await this.remember(file, path, edit, remote, revision, sameContent ? text : undefined);
						return remote;
					}
					if (duplicates.length || (incoming && !extendsText(local, incoming) && await this.isDailyNote(path))) {
						let merged = cloudText;
						for (const other of duplicates.slice(1)) {
							merged = appendDistinct(merged, await this.readRemote(token, other));
						}
						merged = appendDistinct(merged, text);
						if (noteContent(merged) !== local) {
							if (!await this.applyDownload(file, text, merged, remote, revision, edit, true)) return;
							text = merged;
						}
						if (noteContent(merged) === incoming) {
							await this.remember(file, path, edit, remote, revision, text);
							if (duplicates.length) this.handledDuplicates.set(path, this.duplicateSignature(duplicates));
							return remote;
						}
						outgoing = stampedCopy(merged);
					} else if (incoming && !extendsText(local, incoming)) {
						this.pause(path, edit, manual);
						return;
					}
					const currentRemote = (await getFileInfo(token, remote.id)).json;
					if (currentRemote.modifiedTime !== remote.modifiedTime || currentRemote.name !== path || currentRemote.trashed) return;
				}
				if (file.path !== path || revision !== this.revisions.get(path)) return;
				const result = await modifyFile(token, remote.id, new TextEncoder().encode(outgoing).buffer);
				if (result?.json?.id !== remote.id || !result.json.modifiedTime) throw Error("Drive did not confirm the upload");
				confirmed = { id: remote.id, name: path, modifiedTime: result.json.modifiedTime };
			}
			const hashes = await Promise.all([fingerprint(text), fingerprint(outgoing)]);
			localStorage.setItem(this.key + ":upload:" + path, JSON.stringify([confirmed.id, ...hashes]));
			await this.remember(file, path, edit, confirmed, revision, text);
			if (duplicates.length) {
				duplicates[0] = confirmed;
				this.handledDuplicates.set(path, this.duplicateSignature(duplicates));
			}
			return confirmed;
		} catch (error) {
			this.retryAfter.set(path, Date.now() + 5000);
			throw error;
		} finally {
			this.uploading.delete(path);
		}
	}

	private async remember(file: TFile, path: string, edit: PendingEdit, confirmed: RemoteNote, revision?: number, text?: string) {
		delete edit.createdId;
		delete edit.creation;
		edit.independent = false;
		edit.base = confirmed;
		edit.conflict = false;
		localStorage.setItem(this.key + ":" + path, confirmed.modifiedTime);
		localStorage.setItem(this.key + ":id:" + path, confirmed.id);
		const current = this.edits.get(path) === edit ? await this.app.vault.read(file) : undefined;
		if (text !== undefined && current === text && file.path === path && revision === this.revisions.get(path) &&
			this.matchesEditor(file, text) && this.edits.get(path) === edit) {
			this.edits.delete(path);
			this.retryAfter.delete(path);
		}
		this.save();
	}

	async download(file: TFile, token: string, remote: RemoteNote, forced: boolean) {
		const path = file.path;
		if (this.protectedPath(path)) return "Download paused while this note has local edits waiting to sync.";
		const revision = this.revisions.get(path);
		const before = await this.app.vault.read(file);
		if (this.protectedPath(path) || !this.matchesEditor(file, before)) {
			return "Download paused because the local editor and saved note may differ.";
		}
		const confirmed = localStorage.getItem(this.key + ":" + path);
		const stamp = before.match(/^lastSync:\s*(.+)$/m)?.[1];
		const newer = confirmed
			? Date.parse(remote.modifiedTime) > Date.parse(confirmed)
			: stamp && Date.parse(remote.modifiedTime) > Date.parse(stamp) + 3000;
		if (!forced && !newer && noteContent(before)) return "This note is up to date.";
		const incoming = await this.readRemote(token, remote);
		if (!noteContent(incoming) && noteContent(before)) return "The Drive copy is blank. Kept the local text.";
		if (incoming === before && confirmed === remote.modifiedTime) return "This note is up to date.";
		return await this.applyDownload(file, before, incoming, remote, revision)
			? "Download complete."
			: "Download paused because the local note changed during the pull.";
	}
}
