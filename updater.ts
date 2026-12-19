import { DataAdapter, PluginManifest, requestUrl, requireApiVersion } from "obsidian";
import { fingerprint } from "./notes";

const repository = "ChaseThomas/obsidian-gdrive-sync";
const releaseUrl = "https://api.github.com/repos/" + repository + "/releases/latest";
const pluginId = "obsidian-gdrive-sync";

interface Build {
	manifest: string;
	main: string;
}

interface UpdateJournal {
	previous: Build;
	target: string;
	pending: boolean;
}

interface ReleaseAsset {
	name: string;
	browser_download_url: string;
	size: number;
	digest: string;
}

function forkRevision(version: string) {
	const revision = /^0\.9\.9-beta-21\.reconnect\.([1-9][0-9]*)$/.exec(version)?.[1];
	const number = Number(revision);
	if (!Number.isSafeInteger(number)) throw Error("Unrecognized fork version: " + version);
	return number;
}

function parseManifest(text: string): PluginManifest {
	const manifest = JSON.parse(text);
	if (manifest?.id !== pluginId || typeof manifest.version !== "string" ||
		typeof manifest.minAppVersion !== "string" || manifest.isDesktopOnly !== false) {
		throw Error("This manifest does not belong to the desktop and mobile Google Drive Sync fork.");
	}
	forkRevision(manifest.version);
	return manifest;
}

export class ForkUpdater {
	private busy = false;
	private restartRequired = false;
	private readonly folder: string;

	constructor(private adapter: DataAdapter, private installed: PluginManifest, configDir: string) {
		const prefix = configDir + "/plugins/";
		const folder = installed.dir;
		if (installed.id !== pluginId || !folder?.startsWith(prefix) ||
			!/^[^/\\]+$/.test(folder.slice(prefix.length)) ||
			[".", ".."].includes(folder.slice(prefix.length))) {
			throw Error("Obsidian did not identify the installed plugin folder.");
		}
		this.folder = folder;
	}

	private path(name: string) {
		return this.folder + "/" + name;
	}

	private async readBuild(): Promise<Build> {
		const [manifest, main] = await Promise.all([
			this.adapter.read(this.path("manifest.json")),
			this.adapter.read(this.path("main.js")),
		]);
		return { manifest, main };
	}

	private async journal(): Promise<UpdateJournal | undefined> {
		const path = this.path("fork-update-backup.json");
		if (!await this.adapter.exists(path)) return;
		const journal = JSON.parse(await this.adapter.read(path)) as UpdateJournal;
		if (typeof journal.pending !== "boolean" || !/^[a-f0-9]{64}$/.test(journal.target) ||
			typeof journal.previous?.main !== "string" || !journal.previous.main ||
			typeof journal.previous?.manifest !== "string") throw Error("The fork update backup could not be read.");
		parseManifest(journal.previous.manifest);
		return journal;
	}

	private async saveJournal(journal: UpdateJournal) {
		const path = this.path("fork-update-backup.json");
		const text = JSON.stringify(journal);
		if (await this.adapter.exists(path)) await this.adapter.process(path, () => text);
		else await this.adapter.write(path, text);
		if (await this.adapter.read(path) !== text) throw Error("Could not verify the backup. Update stopped.");
	}

	private async replace(build: Build) {
		await this.adapter.process(this.path("main.js"), () => build.main);
		await this.adapter.process(this.path("manifest.json"), () => build.manifest);
		const written = await this.readBuild();
		if (written.main !== build.main || written.manifest !== build.manifest) {
			throw Error("Could not verify the installed build.");
		}
	}

	async recover() {
		const journal = await this.journal();
		if (!journal?.pending) return false;
		const installed = await this.readBuild();
		const complete = await fingerprint(JSON.stringify(installed)) === journal.target;
		if (!complete) await this.replace(journal.previous);
		await this.saveJournal({ ...journal, pending: false });
		return !complete;
	}

	private async change(getBuild: (current: Build) => Promise<Build>) {
		if (this.busy || this.restartRequired) throw Error("Finish the current update or restart Obsidian first.");
		this.busy = true;
		try {
			if ((await this.journal())?.pending) throw Error("Restart Obsidian to recover the interrupted update first.");
			const previous = await this.readBuild();
			if (parseManifest(previous.manifest).version !== this.installed.version) {
				throw Error("The installed files changed. Restart Obsidian before updating.");
			}
			const next = await getBuild(previous);
			const journal = { previous, target: await fingerprint(JSON.stringify(next)), pending: true };
			await this.saveJournal(journal);
			try {
				await this.replace(next);
				await this.saveJournal({ ...journal, pending: false });
			} catch {
				try {
					await this.replace(previous);
					await this.saveJournal({ ...journal, pending: false });
				} catch {
					this.restartRequired = true;
					throw Error("Update interrupted. Restart Obsidian to recover using the backup in the plugin folder.");
				}
				throw Error("Update failed. The previous build was restored.");
			}
			this.restartRequired = true;
			return parseManifest(next.manifest).version;
		} finally {
			this.busy = false;
		}
	}

	async check() {
		const response = await requestUrl({ url: releaseUrl, headers: { Accept: "application/vnd.github+json" } });
		const release = response.json;
		if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== "string" ||
			!Array.isArray(release.assets)) throw Error("The fork did not provide a published release.");
		const version = release.tag_name;
		if (forkRevision(version) <= forkRevision(this.installed.version)) return;
		const assets = ["manifest.json", "main.js"].map(name => {
			const matches = (release.assets as ReleaseAsset[]).filter(asset => asset?.name === name);
			const asset = matches[0];
			const url = "https://github.com/" + repository + "/releases/download/" + version + "/" + name;
			if (matches.length !== 1 || asset.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
				!Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 5_000_000) {
				throw Error("Missing or invalid release asset: " + name);
			}
			return asset;
		});
		return { version, assets };
	}

	private async download(asset: ReleaseAsset) {
		const { arrayBuffer } = await requestUrl({ url: asset.browser_download_url });
		if (arrayBuffer.byteLength !== asset.size || "sha256:" + await fingerprint(arrayBuffer) !== asset.digest) {
			throw Error("Release download failed verification: " + asset.name);
		}
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(arrayBuffer);
	}

	install(release: { version: string; assets: ReleaseAsset[] }) {
		return this.change(async () => {
			const [manifest, main] = await Promise.all(release.assets.map(asset => this.download(asset)));
			const metadata = parseManifest(manifest);
			if (metadata.version !== release.version ||
				forkRevision(metadata.version) <= forkRevision(this.installed.version) ||
				!requireApiVersion(metadata.minAppVersion)) {
				throw Error("The downloaded release is incompatible with this installation.");
			}
			return { manifest, main };
		});
	}

	rollback() {
		return this.change(async () => {
			const journal = await this.journal();
			if (!journal) throw Error("No previous build is saved on this device.");
			return journal.previous;
		});
	}
}
