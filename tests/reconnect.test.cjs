const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const os = require("node:os");

class TFile {
	constructor(name) {
		this.path = name;
		this.stat = { ctime: 1, mtime: 1 };
		this.extension = "md";
	}
}

class Plugin {
	constructor(app) { this.app = app; }
	addStatusBarItem() { return { createEl: () => ({}) }; }
	addRibbonIcon() {}
	addCommand(command) { this[command.id] = command.callback; }
	registerEvent() {}
	async saveData() {}
}

const original = "---\nlastSync: Mon Jan 01 2024 00:00:00 GMT+0000 (Coordinated Universal Time)\n---\nstart";
const cloud = { name: "Test.md", id: "test-id", modifiedTime: "2025-01-01T00:00:00Z" };

// Run the actual bundled plugin in a disposable filesystem vault. Only the
// Obsidian shim can be imported. No network implementation or account exists.
async function setup(options = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-reconnect-"));
	fs.mkdirSync(path.join(root, ".obsidian"));
	const file = new TFile(options.path ?? cloud.name);
	fs.mkdirSync(path.dirname(path.join(root, file.path)), { recursive: true });
	const read = f => fs.readFileSync(path.join(root, f.path), "utf8");
	const write = (text, f = file) => fs.writeFileSync(path.join(root, f.path), text);
	write(options.initial ?? original);
	const events = {};
	const on = (name, listener) => { events[name] = listener; };
	const notices = [];
	const requests = [];
	const store = new Map();
	if (!options.emptyDrive) {
		const key = "gdrive-sync:" + path.basename(root) + ":pending";
		store.set(key + ":" + file.path, options.lastConfirmed ?? cloud.modifiedTime);
		store.set(key + ":id:" + file.path, cloud.id);
	}
	let now = Date.now();
	const mock = {
		Plugin, TFile, requireApiVersion: version => version === "1.7.2",
		moment(name, format) {
			const valid = format === "MMMM Do, YYYY" && name === "December 18th, 2026";
			return { isValid: () => valid, format: () => name };
		},
		Modal: class {}, PluginSettingTab: class {}, MarkdownView: class {},
		Notice: class { constructor(message) { notices.push(message); } },
		requestUrl: async request => {
			requests.push(request);
			if (request.method === "DELETE") throw Error("Unexpected deletion");
			const response = await fixture.onRequest?.(request);
			if (response) return response;
			if (request.url.includes("alt=media")) {
				return { arrayBuffer: new TextEncoder().encode("remote text").buffer };
			}
			if (request.method === "PATCH") {
				fixture.remote.modifiedTime = "2026-01-01T00:00:00Z";
				return { json: { ...fixture.remote } };
			}
			return { json: { ...fixture.remote, files: [{ ...fixture.remote }] } };
		}
	};
	const context = {
		fetch: async () => ({}), window: { FormData }, crypto: require('node:crypto').webcrypto, FormData, Blob, URLSearchParams, module: { exports: {} }, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout,
		console: { log() {}, error() {} },
		Date: class extends Date { static now() { return now; } },
		localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
		require(name) { assert.equal(name, "obsidian"); return mock; }
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../main.js"), "utf8"), context);
	const vault = {
		configDir: ".obsidian",
		adapter: {
			exists: async () => Boolean(options.daily),
			read: async () => JSON.stringify(options.daily),
		},
		on, read, readBinary: async f => new TextEncoder().encode(read(f)).buffer, cachedRead: read, getName: () => path.basename(root),
		getAbstractFileByPath: name => name === file.path ? file : null,
		getFiles: () => [file],
		process: async (f, fn) => {
			write(fn(read(f)), f);
			await events.modify(f);
		},
		modifyBinary: async (f, bytes) => write(new TextDecoder().decode(bytes), f),
		trash() { throw Error("Unexpected trash"); }
	};
	const workspace = {
		on, onLayoutReady() {}, layoutReady: true, getLeavesOfType: () => [], getActiveFile: () => file
	};
	async function restart(manifest) {
		const plugin = new context.module.exports.default({ vault, workspace });
		plugin.settings = { filesList: options.emptyDrive ? [] : [{ ...cloud, name: file.path }], blacklistPaths: [], vaultId: "fake", vaultInit: true };
		if (manifest) plugin.manifest = manifest;
		plugin.cloudFiles = [file.path];
		plugin.connectedToInternet = true;
		plugin.layoutReady = true;
		plugin.attachmentTrackingInitializationComplete = true;
		await plugin.onload();
		return plugin;
	}
	const fixture = {
		root, file, vault, workspace, events, requests, notices, restart, write, remote: { ...cloud, name: file.path },
		read: () => read(file), tick: () => { now += 6000; }, plugin: await restart()
	};
	return fixture;
}

test("typing while Drive media is in flight survives an automatic refresh", async () => {
	const f = await setup({ lastConfirmed: '2024-01-01T00:00:00Z' });
	f.onRequest = async r => {
		if (!r.url.includes("alt=media")) return;
		f.write("paragraph typed while reconnecting");
		await f.events.modify(f.file);
	};
	await f.plugin.getLatestContent(f.file);
	assert.ok(f.requests.length);
	assert.equal(f.read(), "paragraph typed while reconnecting");
});

test("a forced download rechecks unsaved editor text at write time", async () => {
	const f = await setup();
	f.onRequest = () => {
		f.workspace.activeEditor = { file: f.file, editor: { getValue: () => "unsaved" } };
	};
	await f.plugin["drive-download-current"]();
	assert.equal(f.read(), original);
	assert.ok(f.notices.some(message => message.includes("paused")));
});

test("atomic check catches a disk edit before its modify event arrives", async () => {
	const f = await setup({ lastConfirmed: '2024-01-01T00:00:00Z' });
	f.onRequest = () => f.write("changed on disk");
	await f.plugin.getLatestContent(f.file);
	assert.equal(f.read(), "changed on disk");
});

test("edits during pending replay stay protected across restart and upload on retry", async () => {
	const f = await setup();
	f.plugin.completingPendingSync = true;
	f.write("typed during replay");
	await f.events.modify(f.file);
	const plugin = await f.restart();
	await plugin.getLatestContent(f.file, "forced");
	assert.equal(f.read(), "typed during replay");
	await plugin.checkAndEmptySyncQueue();
	assert.equal(f.requests.at(-1).method, "PATCH");
	assert.match(new TextDecoder().decode(f.requests.at(-1).body), /typed during replay$/);
	assert.equal(f.read(), "typed during replay");
	assert.equal(plugin.notes.protectedPath(f.file.path), false);
});

test("typing during upload cannot be acknowledged by the earlier upload", async () => {
	const f = await setup();
	f.write("first");
	await f.events.modify(f.file);
	f.onRequest = async r => {
		if (r.method === "PATCH") {
			f.write("first and second");
			await f.events.modify(f.file);
		}
	};
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	await f.plugin.getLatestContent(f.file, "forced");
	assert.equal(f.read(), "first and second");
	assert.ok(f.plugin.notes.protectedPath(f.file.path));
	f.onRequest = null;
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	assert.equal(f.requests.filter(r => r.method === "PATCH").length, 2);
	assert.match(new TextDecoder().decode(f.requests.at(-1).body), /first and second$/);
});

test("a concurrent Drive edit pauses automatic transfers in both directions", async () => {
	const f = await setup();
	f.write("mine");
	await f.events.modify(f.file);
	f.remote.modifiedTime = "2027-01-01T00:00:00Z";
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	await f.plugin.getLatestContent(f.file);
	assert.ok(f.requests.every(r => r.method === "GET"));
	assert.equal(f.read(), "mine");
	assert.ok(f.notices.some(message => message.includes("paused")));
});

test("a clean note can still download without uploading it back", async () => {
	const f = await setup({ lastConfirmed: '2024-01-01T00:00:00Z' });
	await f.plugin.getLatestContent(f.file);
	assert.equal(f.read(), "remote text");
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	assert.deepEqual(f.requests.map(r => r.method), ["GET", "GET"]);
	assert.equal(f.plugin.notes.protectedPath(f.file.path), false);
});

test("connection recovery protects edits made while refreshing the Drive list", async () => {
	const f = await setup();
	f.plugin.connectedToInternet = false;
	f.plugin.pendingSync = true;
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	f.onRequest = async r => {
		if (!r.url.includes("pageSize") || f.requests.length !== 1) return;
		f.write("typed while reconnecting");
		await f.events.modify(f.file);
	};
	await f.plugin.checkForConnectivity();
	assert.equal(f.plugin.connectedToInternet, true);
	assert.equal(f.plugin.pendingSync, false);
	assert.equal(f.read(), "typed while reconnecting");
	assert.equal(f.requests.some(r => r.url.includes("alt=media")), false);
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	assert.equal(f.requests.at(-1).method, "PATCH");
	assert.match(new TextDecoder().decode(f.requests.at(-1).body), /typed while reconnecting$/);
});

test("editor events protect text before a disk save, even during replay", async () => {
	const f = await setup();
	f.plugin.completingPendingSync = true;
	f.events["editor-change"]({ getValue: () => "unsaved paragraph" }, { file: f.file });
	f.plugin.completingPendingSync = false;
	await f.plugin.getLatestContent(f.file);
	assert.equal(f.requests.length, 0);
	assert.ok(f.plugin.notes.protectedPath(f.file.path));
});

test("edits during actual offline replay survive the first automatic pull", async () => {
	const f = await setup();
	const pending = new TFile("pendingSync-gdrive-plugin");
	pending.extension = "";
	f.write(JSON.stringify({
		pendingSyncItems: [{ action: "RENAME", fileID: "other", timeStamp: "2023-01-01" }],
		finalNamesForFileID: { other: "Other.md" }
	}), pending);
	const lookup = f.vault.getAbstractFileByPath;
	f.vault.getAbstractFileByPath = name => name === pending.path ? pending : lookup(name);
	f.vault.modify = async (file, text) => f.write(text, file);
	f.plugin.connectedToInternet = false;
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	f.onRequest = async request => {
		if (!request.url.endsWith("/other")) return;
		assert.ok(f.plugin.completingPendingSync);
		f.write(original + " plus a new paragraph");
		await f.events.modify(f.file);
	};
	await f.plugin.checkForConnectivity();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(f.read(), original + " plus a new paragraph");
	assert.equal(f.requests.some(r => r.url.includes("alt=media")), false);
});

test("refresh retains a tracked local note listed after the first 1,000 items", async () => {
	const f = await setup();
	const firstPage = Array.from({ length: 1000 }, (_, index) => ({
		id: String(index), name: "Other-" + index + ".md",
	}));
	f.plugin.settings.blacklistPaths = ["Other-"];
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	f.workspace.getActiveFile = () => null;
	const trashed = [];
	f.vault.trash = async file => { trashed.push(file.path); };
	f.onRequest = request => {
		const params = new URL(request.url).searchParams;
		assert.ok(params.get("fields").includes("nextPageToken"));
		assert.equal(params.get("pageSize"), "1000");
		assert.match(params.get("q"), /'fake' in parents/);
		const token = params.get("pageToken");
		if (token === "page +/= two") return { json: { files: [], nextPageToken: "three" } };
		if (token === "three") return { json: { files: [cloud] } };
		assert.equal(token, null);
		return { json: { files: firstPage, nextPageToken: "page +/= two" } };
	};
	await f.plugin.refreshAll();
	assert.equal(f.requests.length, 3);
	assert.equal(f.plugin.settings.filesList.length, 1001);
	assert.deepEqual(trashed, []);
	assert.equal(f.read(), original);
});

for (const mode of ["failed page", "incomplete search", "repeated token", "empty folder"]) {
	test("refresh preserves local notes on " + mode, async () => {
		const f = await setup();
		const previous = [{ id: "cached", name: "Cached.md" }];
		f.plugin.settings.filesList = previous;
		f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
		f.plugin.settings.blacklistPaths = ["Cached.md"];
		f.plugin.checkForConnectivity = async () => {};
		f.workspace.getActiveFile = () => null;
		const trashed = [];
		f.vault.trash = async file => { trashed.push(file.path); };
		f.onRequest = request => {
			const token = new URL(request.url).searchParams.get("pageToken");
			if (mode === "empty folder") return { json: { files: [] } };
			if (!token || mode === "repeated token") return { json: { files: [], nextPageToken: "next" } };
			if (mode === "failed page") throw Error("Drive unavailable");
			return { json: { files: [cloud], incompleteSearch: true } };
		};
		await f.plugin.refreshAll();
		assert.equal(f.requests.length, mode === "empty folder" ? 1 : 2);
		if (mode !== "empty folder") assert.equal(f.plugin.settings.filesList, previous);
		assert.deepEqual(trashed, []);
		assert.equal(f.read(), original);
	});
}

test("a missing attachment with only legacy tracking stays local", async () => {
	const f = await setup();
	f.file.extension = "png";
	f.vault.adapter.list = async () => ({ files: [f.file.path] });
	f.plugin.adapter = { remove: async () => {} };
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	f.plugin.settings.blacklistPaths = ["Other.md"];
	f.workspace.getActiveFile = () => null;
	let trashed = false;
	f.vault.trash = async file => {
		trashed = true;
		await f.events.delete(file);
	};
	f.onRequest = () => ({ json: { files: [{ id: "other", name: "Other.md" }] } });
	await f.plugin.refreshAll();
	assert.equal(trashed, false);
	assert.deepEqual(f.requests.map(request => request.method), ["GET"]);
});

const dailyPath = "Daily Notes/December 18th, 2026.md";

function simulatedDrive() {
	const files = new Map();
	let nextId = 0;
	let revision = 0;
	const writes = [];
	let loseResponse = false;
	let hideNextListing = false;
	const metadata = ({ text, ...file }) => file;
	const time = () => new Date(Date.UTC(2026, 11, 18, 0, 0, revision++)).toISOString();

	async function request({ url, method, body, contentType }) {
		const { pathname, searchParams } = new URL(url);
		if (pathname.endsWith("/generateIds")) return { json: { ids: ["reserved-" + ++nextId] } };
		if (method === "POST") {
			const boundary = contentType.split("boundary=")[1];
			const parts = new TextDecoder().decode(body).split("--" + boundary);
			const detail = JSON.parse(parts[1].slice(parts[1].indexOf("\r\n\r\n") + 4));
			writes.push({ method, id: detail.id });
			if (files.has(detail.id)) return { status: 409, json: {} };
			const text = parts[2].slice(parts[2].indexOf("\r\n\r\n") + 4, -2);
			const file = { ...detail, text, modifiedTime: time() };
			files.set(detail.id, file);
			if (loseResponse) {
				loseResponse = false;
				throw Error("Connection lost after Drive accepted create");
			}
			return { status: 200, json: metadata(file) };
		}
		if (pathname.endsWith("/files")) {
			if (hideNextListing) {
				hideNextListing = false;
				return { json: { files: [] } };
			}
			const name = searchParams.get("q")?.match(/ and name = '(.+)'$/)?.[1];
			return { json: { files: [...files.values()].filter(file => !name || file.name === name).map(metadata) } };
		}
		const id = pathname.split("/").at(-1);
		const file = files.get(id);
		assert.ok(file, "request targeted an existing simulated Drive ID");
		if (method === "PATCH") {
			writes.push({ method, id });
			file.text = new TextDecoder().decode(body);
			file.modifiedTime = time();
		}
		if (searchParams.get("alt") === "media") {
			return { arrayBuffer: new TextEncoder().encode(file.text).buffer };
		}
		return { json: metadata(file) };
	}
	return {
		files, writes, request,
		loseNextCreateResponse: () => { loseResponse = true; },
		hideNextListing: () => { hideNextListing = true; },
		seed: (text, id = "existing") => files.set(id, {
			id, name: dailyPath, parents: ["fake"], modifiedTime: time(), text,
		}),
	};
}

async function dailyDevice(drive, initial = "") {
	const f = await setup({
		path: dailyPath, initial, emptyDrive: true,
		daily: { folder: "Daily Notes", format: "MMMM Do, YYYY" },
	});
	f.onRequest = drive.request;
	await f.events.create(f.file);
	return f;
}

async function typeIn(f, text) {
	f.write(text);
	f.events["editor-change"]({ getValue: () => text }, { file: f.file });
	await f.events.modify(f.file);
}

async function syncQueue(f) {
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
}

for (const writer of ["phone", "Mac"]) {
	test("an unedited daily note receives the edited copy from the " + writer, async () => {
		const drive = simulatedDrive();
		const phone = await dailyDevice(drive);
		const mac = await dailyDevice(drive, " \n\t");
		const [edited, blank] = writer === "phone" ? [phone, mac] : [mac, phone];
		await syncQueue(blank);
		assert.equal(drive.files.size, 0);
		await typeIn(edited, "I wrote this on my " + writer);
		await syncQueue(edited);
		blank.plugin.settings.filesList = [...drive.files.values()];
		await syncQueue(blank);
		assert.match(blank.read(), new RegExp("I wrote this on my " + writer + "$"));
		assert.equal(drive.files.size, 1);
		assert.deepEqual(drive.writes.map(write => write.method), ["POST"]);
	});
}

test("an existing blank Drive copy can receive the edited note without creating a duplicate", async () => {
	const drive = simulatedDrive();
	drive.seed("---\nlastSync: 2026-12-18\n---\n  \n");
	const mac = await dailyDevice(drive);
	const phone = await dailyDevice(drive);
	await typeIn(mac, "An entry from the Mac");
	await syncQueue(mac);
	await syncQueue(phone);
	assert.match(phone.read(), /An entry from the Mac$/);
	assert.deepEqual(drive.writes, [{ method: "PATCH", id: "existing" }]);
});

test("independent entries in two daily notes converge with Drive text first", async () => {
	const drive = simulatedDrive();
	const mac = await dailyDevice(drive);
	const phone = await dailyDevice(drive);
	await typeIn(phone, "# Today\nPhone entry");
	await syncQueue(phone);
	mac.plugin.settings.filesList = [{ ...drive.files.values().next().value }];
	await typeIn(mac, "# Today\nMac entry");
	await syncQueue(mac);
	const combined = "# Today\nPhone entry\n\n## From another device\n\nMac entry";
	assert.equal(mac.read(), combined);
	phone.plugin.settings.filesList = [{ ...drive.files.values().next().value }];
	await phone.plugin.getLatestContent(phone.file);
	assert.match(phone.read(), /Phone entry[\s\S]*From another device[\s\S]*Mac entry$/);
	assert.equal((phone.read().match(/# Today/g) || []).length, 1);
	await syncQueue(mac);
	await syncQueue(phone);
	assert.deepEqual(drive.writes.map(write => write.method), ["POST", "PATCH"]);
});

test("a template carrying lastSync cannot send a locally created daily note to trash", async () => {
	const drive = simulatedDrive();
	const f = await dailyDevice(drive, "---\nlastSync: 2026-12-18\n---\n# My template");
	f.workspace.getActiveFile = () => null;
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	f.plugin.settings.blacklistPaths = ["Unrelated.md"];
	const seenTrash = [];
	f.vault.trash = async file => seenTrash.push(file.path);
	drive.files.set("unrelated", { id: "unrelated", name: "Unrelated.md" });
	await f.plugin.refreshAll();
	assert.deepEqual(seenTrash, []);
	assert.match(f.read(), /# My template$/);
});

test("a lost create response, a stale listing, and a restart reuse the same Drive ID", async () => {
	const drive = simulatedDrive();
	const f = await dailyDevice(drive);
	await typeIn(f, "First paragraph");
	drive.loseNextCreateResponse();
	await syncQueue(f);
	assert.equal(drive.files.size, 1);

	f.plugin = await f.restart();
	await typeIn(f, "First paragraph\nTyped during the outage");
	drive.hideNextListing();
	await syncQueue(f);
	await syncQueue(f);
	await syncQueue(f);
	assert.equal(drive.files.size, 1);
	assert.deepEqual(drive.writes, [
		{ method: "POST", id: "reserved-1" },
		{ method: "POST", id: "reserved-1" },
		{ method: "PATCH", id: "reserved-1" },
	]);
	assert.match(drive.files.get("reserved-1").text, /Typed during the outage$/);
	assert.equal(f.read(), "First paragraph\nTyped during the outage");
});

test("a second sentence survives a failed update and uploads without a merge heading", async () => {
	const drive = simulatedDrive();
	const mac = await dailyDevice(drive);
	await typeIn(mac, "First sentence.");
	await syncQueue(mac);
	await typeIn(mac, "First sentence. Second sentence.");
	mac.onRequest = request => {
		if (request.method === "PATCH") throw Error("Disconnected before sending updated content");
		return drive.request(request);
	};
	await syncQueue(mac);
	assert.equal(mac.read(), "First sentence. Second sentence.");
	assert.ok(mac.plugin.notes.protectedPath(dailyPath));
	assert.match([...drive.files.values()][0].text, /First sentence\.$/);
	mac.onRequest = drive.request;
	await syncQueue(mac);
	assert.match([...drive.files.values()][0].text, /First sentence\. Second sentence\.$/);
	assert.equal(mac.read(), "First sentence. Second sentence.");
	assert.doesNotMatch(mac.read(), /From another device/);
	assert.equal(mac.plugin.notes.protectedPath(dailyPath), false);
});

test("two Drive IDs for the same date converge through one copy without repeatedly appending text", async () => {
	const drive = simulatedDrive();
	drive.seed("Phone paragraph", "a");
	drive.seed("Mac paragraph", "b");
	const mac = await dailyDevice(drive, "Mac paragraph");
	const phone = await dailyDevice(drive, "Phone paragraph");
	await syncQueue(mac);
	await syncQueue(phone);
	assert.equal(mac.read(), phone.read());
	assert.equal(mac.read(), "Phone paragraph\n\n## From another device\n\nMac paragraph");
	assert.equal(drive.files.get("b").text, "Mac paragraph");
	assert.deepEqual(drive.writes, [{ method: "PATCH", id: "a" }]);
	mac.plugin.settings.filesList = [...drive.files.values()];
	await mac.plugin.getLatestContent(mac.file);
	await syncQueue(mac);
	assert.deepEqual(drive.writes, [{ method: "PATCH", id: "a" }]);
});

test("a lost update acknowledgment followed by more typing preserves normal sentence order", async () => {
	const drive = simulatedDrive();
	const mac = await dailyDevice(drive);
	await typeIn(mac, "First sentence.");
	await syncQueue(mac);
	await typeIn(mac, "First sentence. Second sentence.");
	mac.onRequest = async request => {
		const response = await drive.request(request);
		if (request.method === "PATCH") throw Error("Drive saved the text but the response was lost");
		return response;
	};
	await syncQueue(mac);
	assert.match([...drive.files.values()][0].text, /First sentence\. Second sentence\.$/);
	await typeIn(mac, "First sentence. Second sentence. Third sentence.");
	mac.onRequest = drive.request;
	await syncQueue(mac);
	assert.match([...drive.files.values()][0].text, /First sentence\. Second sentence\. Third sentence\.$/);
	assert.doesNotMatch(mac.read(), /From another device/);
	assert.equal(mac.plugin.notes.protectedPath(dailyPath), false);
});

const checksum = text => require("node:crypto").createHash("sha256").update(text).digest("hex");

function trashDrive() {
	const info = { ...cloud, version: "7", sha256Checksum: checksum(original), mimeType: "text/markdown",
		parents: ["fake"], trashed: false };
	const writes = [];
	async function request({ method, url, body }) {
		const target = new URL(url);
		if (target.pathname.endsWith("/files")) {
			assert.match(target.searchParams.get("fields"), /sha256Checksum/);
			return { json: { files: info.trashed ? [] : [{ ...info }] } };
		}
		assert.equal(target.pathname, "/drive/v3/files/test-id");
		if (method === "PATCH") {
			const patch = JSON.parse(body);
			assert.deepEqual(patch, { trashed: true, appProperties: {
				obsidianDeletedHash: info.sha256Checksum, obsidianDeletedVersion: info.version,
			} });
			writes.push(patch);
			Object.assign(info, patch, { explicitlyTrashed: true, version: "8" });
		}
		return { json: { ...info } };
	}
	return { info, writes, request };
}

async function device(drive) {
	const f = await setup({ path: drive.info.name, daily: { folder: "Daily Notes", format: "MMMM Do, YYYY" } });
	f.workspace.getActiveFile = () => null;
	f.onRequest = drive.request;
	f.trashed = [];
	f.vault.trash = async (file, system) => {
		assert.equal(system, false);
		f.trashed.push(file.path);
		await f.remove();
	};
	f.remove = async () => {
		f.vault.getFiles = () => [];
		f.vault.getAbstractFileByPath = () => null;
		await f.events.delete(f.file);
	};
	f.refresh = async () => {
		f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
		f.plugin.checkForConnectivity = async () => {};
		await f.plugin.refreshAll();
	};
	return f;
}

test("migration never infers deletion from a missing file or an old lastSync header", async () => {
	const drive = trashDrive();
	const mac = await device(drive);
	const phone = await device(drive);
	await mac.remove();
	await mac.refresh();
	assert.equal(drive.writes.length, 0);
	drive.info.trashed = true;
	drive.info.explicitlyTrashed = true;
	drive.info.appProperties = { obsidianDeletedHash: checksum(original), obsidianDeletedVersion: "7" };
	await phone.refresh();
	assert.deepEqual(phone.trashed, []);
	assert.equal(phone.requests.length, 1);
});

test("verified offline deletion survives restart, uses Drive Trash, and reaches a closed peer once", async () => {
	const drive = trashDrive();
	const mac = await device(drive);
	const phone = await device(drive);
	await mac.refresh();
	await phone.refresh();
	assert.equal(drive.writes.length, 0);
	mac.plugin.connectedToInternet = false;
	await mac.remove();
	mac.plugin = await mac.restart();
	await mac.refresh();
	assert.equal(drive.writes.length, 1);
	phone.plugin = await phone.restart();
	await phone.refresh();
	await phone.refresh();
	assert.deepEqual(phone.trashed, [cloud.name]);
	assert.equal(drive.writes.length, 1);
	assert.equal(phone.requests.some(r => r.method === "PATCH"), false);
});

for (const mode of ["queued edit", "editor", "disk edit", "typing during verification", "new creation",
	"wrong folder", "unmarked trash", "older version", "changed bytes", "lost access", "restored"]) {
	test("a remote deletion preserves local content on " + mode, async () => {
		const drive = trashDrive();
		const mac = await device(drive);
		const phone = await device(drive);
		await mac.refresh();
		await phone.refresh();
		await mac.remove();
		await mac.refresh();
		assert.equal(drive.writes.length, 1);
		const text = original + " second sentence";
		switch (mode) {
			case "queued edit":
				phone.plugin.connectedToInternet = false;
				await typeIn(phone, text);
				phone.plugin = await phone.restart();
				break;
			case "editor": phone.workspace.activeEditor = { file: phone.file, editor: { getValue: () => text } }; break;
			case "disk edit": phone.write(text); break;
			case "new creation": await phone.events.create(phone.file); break;
			case "wrong folder": drive.info.parents = ["other"]; break;
			case "unmarked trash": delete drive.info.appProperties; break;
			case "older version": drive.info.appProperties.obsidianDeletedVersion = "3"; break;
			case "changed bytes": drive.info.sha256Checksum = checksum("new"); break;
			case "restored": drive.info.trashed = false; break;
			default:
				phone.onRequest = async request => {
					if (request.url.includes("/files/test-id")) {
						if (mode === "lost access") throw Error("404");
						await typeIn(phone, text);
					}
					return drive.request(request);
				};
		}
		await phone.refresh();
		assert.deepEqual(phone.trashed, []);
		if (["queued edit", "disk edit", "typing during verification"].includes(mode)) assert.equal(phone.read(), text);
		assert.equal(drive.writes.length, 1);
	});
}

for (const mode of ["newer remote", "recreated", "different local content", "folder", "duplicate", "lost response"]) {
	test("Drive trash safety on " + mode, async () => {
		const drive = trashDrive();
		const mac = await device(drive);
		if (mode === "different local content") mac.write("local");
		await mac.refresh();
		await mac.remove();
		if (mode === "newer remote") drive.info.version = "9";
		if (mode === "folder") drive.info.mimeType = "application/vnd.google-apps.folder";
		if (mode === "recreated") {
			mac.vault.getAbstractFileByPath = () => mac.file;
			await mac.events.create(mac.file);
		}
		mac.onRequest = async request => {
			const response = await drive.request(request);
			if (mode === "duplicate" && response.json.files) response.json.files.push({ ...drive.info, id: "second" });
			if (mode === "lost response" && request.method === "PATCH") throw Error("reply lost");
			return response;
		};
		await mac.refresh();
		await mac.refresh();
		assert.equal(drive.writes.length, mode === "lost response" ? 1 : 0);
	});
}

test("a legacy offline DELETE is retired without touching Drive", async () => {
	const drive = trashDrive();
	const f = await device(drive);
	const pending = new TFile("pendingSync-gdrive-plugin");
	pending.extension = "";
	f.write(JSON.stringify({
		pendingSyncItems: [{ action: "DELETE", fileID: cloud.id, timeStamp: "2030-01-01" }],
		finalNamesForFileID: {}
	}), pending);
	const lookup = f.vault.getAbstractFileByPath;
	f.vault.getAbstractFileByPath = path => path === pending.path ? pending : lookup(path);
	f.vault.modify = async (file, text) => f.write(text, file);
	f.plugin.settings.accessTokenExpiryTime = "2099-01-01";
	await f.plugin.completeAllPendingSyncs();
	assert.deepEqual(JSON.parse(f.vault.read(pending)).pendingSyncItems, []);
	assert.ok(f.requests.every(request => request.method === "GET"));
	assert.deepEqual(f.trashed, []);
});

test("a burst of local file removals cannot enqueue a batch of Drive trash writes", async () => {
	const f = await device(trashDrive());
	const files = Array.from({ length: 6 }, (_, i) => new TFile("note-" + i + ".md"));
	const entries = files.map((file, i) => ({
		...trashDrive().info, id: "id-" + i, name: file.path
	}));
	for (const file of files) f.write(original, file);
	f.vault.getFiles = () => files;
	f.vault.getAbstractFileByPath = name => files.find(file => file.path === name);
	f.onRequest = () => ({ json: { files: entries } });
	await f.refresh();
	for (const file of files) await f.events.delete(file);
	f.vault.getFiles = () => [];
	f.vault.getAbstractFileByPath = () => null;
	await f.refresh();
	assert.ok(f.notices.some(message => message.includes("batch of 6")));
	assert.ok(f.requests.every(request => request.method === "GET"));
});

test("a peer with a newly created offline daily note keeps every sentence across reconnect", async () => {
	const drive = trashDrive();
	drive.info.name = dailyPath;
	const mac = await device(drive);
	const phone = await device(drive);
	await mac.refresh();
	await phone.refresh();
	phone.plugin.connectedToInternet = false;
	await mac.remove();
	await mac.refresh();
	await phone.events.create(phone.file);
	await typeIn(phone, "First sentence. Second sentence.");
	phone.plugin = await phone.restart();
	await phone.refresh();
	assert.equal(phone.read(), "First sentence. Second sentence.");
	assert.ok(phone.plugin.notes.protectedPath(phone.file.path));
	assert.deepEqual(phone.trashed, []);
	assert.equal(drive.writes.length, 1);
});

test("an uploaded note can be deleted even when its generated sync header differs on disk", async () => {
	const drive = trashDrive();
	const mac = await device(drive);
	await mac.refresh();
	await typeIn(mac, original + " More text.");
	mac.onRequest = async request => {
		if (request.method === "PATCH" && request.url.includes("/upload/")) {
			const uploaded = new TextDecoder().decode(request.body);
			assert.notEqual(uploaded, mac.read());
			drive.info.sha256Checksum = checksum(uploaded);
			drive.info.modifiedTime = "2026-12-01T00:00:00Z";
			return { json: { ...drive.info } };
		}
		return drive.request(request);
	};
	await syncQueue(mac);
	await mac.refresh();
	await mac.remove();
	await mac.refresh();
	assert.equal(drive.writes.length, 1);
});

test("manual download pulls a new Drive daily note even before the listing refreshes", async () => {
	const f = await setup({ path: dailyPath, initial: "", emptyDrive: true });
	f.plugin.cloudFiles = [];
	f.remote.modifiedTime = "2026-12-19T01:30:00Z";
	f.onRequest = request => {
		if (request.url.includes("alt=media")) {
			return { arrayBuffer: new TextEncoder().encode("New text from the phone").buffer };
		}
		const query = new URL(request.url).searchParams.get("q");
		if (query) {
			assert.match(query, /name = 'Daily Notes\/December 18th, 2026.md'/);
			return { json: { files: [f.remote] } };
		}
	};
	await f.plugin["drive-download-current"]();
	assert.equal(f.read(), "New text from the phone");
	assert.ok(f.notices.includes("Download complete."));
});

test("manual and automatic downloads do not overwrite one another or report a false edit", async () => {
	const f = await setup();
	let startMedia;
	let finishMedia;
	const mediaStarted = new Promise(resolve => { startMedia = resolve; });
	f.onRequest = request => {
		if (!request.url.includes("alt=media")) return;
		startMedia();
		return new Promise(resolve => { finishMedia = resolve; });
	};
	const manual = f.plugin["drive-download-current"]();
	await mediaStarted;
	await f.plugin.getLatestContent(f.file);
	await f.plugin["drive-download-current"]();
	assert.ok(f.notices.includes("A download check is already in progress for this note."));
	finishMedia({ arrayBuffer: new TextEncoder().encode("New text from the phone").buffer });
	await manual;
	assert.equal(f.read(), "New text from the phone");
	assert.equal(f.requests.filter(request => request.url.includes("alt=media")).length, 1);
});

test("manual download distinguishes a blank cloud copy from unsaved local edits", async () => {
	const f = await setup();
	f.onRequest = request => {
		if (request.url.includes("alt=media")) return { arrayBuffer: new ArrayBuffer(0) };
	};
	await f.plugin["drive-download-current"]();
	assert.equal(f.read(), original);
	assert.ok(f.notices.includes("The Drive copy is blank. Kept the local text."));
});

async function updateDevice() {
	const f = await setup();
	const dir = ".obsidian/plugins/Obsidian GDrive Sync";
	const folder = path.join(f.root, dir);
	fs.mkdirSync(folder, { recursive: true });
	const current = { ...require("../manifest.json"), dir };
	const nextVersion = "0.9.9-beta-21.reconnect.7";
	const next = { ...current, version: nextVersion };
	const manifest = JSON.stringify(current);
	const main = "// seed build";
	const settings = '{"vaultId":"personal-vault","refreshToken":"test-only"}\n';
	const previous = { manifest, main };
	fs.writeFileSync(path.join(folder, "manifest.json"), manifest);
	fs.writeFileSync(path.join(folder, "main.js"), main);
	fs.writeFileSync(path.join(folder, "data.json"), settings);
	fs.writeFileSync(path.join(folder, "styles.css"), "/* existing CSS */");

	const writes = [];
	let failWrite;
	const resolve = relative => path.join(f.root, relative);
	f.vault.adapter = {
		exists: async relative => fs.existsSync(resolve(relative)),
		read: async relative => fs.readFileSync(resolve(relative), "utf8"),
		write: async (relative, content) => {
			assert.ok(relative.startsWith(dir + "/"));
			writes.push(path.basename(relative));
			if (failWrite?.(path.basename(relative), content)) throw Error("simulated interrupted write");
			fs.writeFileSync(resolve(relative), content);
		},
		async process(relative, transform) {
			const content = transform(await this.read(relative));
			await this.write(relative, content);
			return content;
		},
	};
	const installed = await f.restart(current);
	const updater = installed.forkUpdater;
	const payloads = { "manifest.json": JSON.stringify(next), "main.js": "// verified release build" };
	const repository = "ChaseThomas/obsidian-gdrive-sync";
	const release = {
		tag_name: nextVersion, draft: false, prerelease: false,
		assets: Object.entries(payloads).map(([name, payload]) => ({
			name, size: Buffer.byteLength(payload), digest: "sha256:" + checksum(payload),
			browser_download_url: "https://github.com/" + repository + "/releases/download/" + nextVersion + "/" + name,
		})),
	};
	f.onRequest = async request => {
		if (request.url === "https://api.github.com/repos/" + repository + "/releases/latest") return { json: release };
		const asset = release.assets.find(asset => asset.browser_download_url === request.url);
		assert.ok(asset, "only contacts the configured fork");
		assert.equal(request.headers, undefined, "no vault or Drive credentials are sent");
		return { arrayBuffer: new TextEncoder().encode(payloads[asset.name]).buffer };
	};
	const read = name => fs.readFileSync(path.join(folder, name), "utf8");
	return { f, folder, current, next, previous, settings, updater, writes, read, release, payloads,
		fail: callback => { failWrite = callback; } };
}

test("fork update checks without writing, installs into the existing folder, and can roll back", async () => {
	const u = await updateDevice();
	const release = await u.updater.check();
	assert.deepEqual(u.writes, []);
	await u.updater.install(release);
	assert.equal(u.read("main.js"), u.payloads["main.js"]);
	assert.equal(u.read("manifest.json"), u.payloads["manifest.json"]);
	assert.equal(u.read("data.json"), u.settings);
	assert.equal(u.read("styles.css"), "/* existing CSS */");
	assert.equal(u.f.read(), original);
	assert.ok(u.writes.every(name => ["main.js", "manifest.json", "fork-update-backup.json"].includes(name)));
	const restarted = await u.f.restart(u.next);
	assert.equal(await restarted.forkUpdater.check(), undefined);
	await restarted.forkUpdater.rollback();
	assert.equal(u.read("main.js"), u.previous.main);
	assert.equal(u.read("manifest.json"), u.previous.manifest);
	assert.equal(u.read("data.json"), u.settings);
});

for (const kind of ["corrupt asset", "other repository", "wrong manifest", "old release"]) {
	test("fork updater leaves files untouched for " + kind, async () => {
		const u = await updateDevice();
		if (kind === "corrupt asset") u.payloads["main.js"] = "// corrupted release";
		if (kind === "other repository") u.release.assets[1].browser_download_url = "https://other.example/main.js";
		if (kind === "wrong manifest") {
			u.payloads["manifest.json"] = JSON.stringify({ ...u.next, id: "wrong-id" });
			u.release.assets[0].size = Buffer.byteLength(u.payloads["manifest.json"]);
			u.release.assets[0].digest = "sha256:" + checksum(u.payloads["manifest.json"]);
		}
		if (kind === "old release") u.release.tag_name = "0.9.9-beta-21.reconnect.5";
		if (kind === "other repository") await assert.rejects(u.updater.check(), /invalid release asset/);
		else if (kind === "old release") assert.equal(await u.updater.check(), undefined);
		else {
			const release = await u.updater.check();
			await assert.rejects(u.updater.install(release), /verification|manifest/);
		}
		assert.deepEqual(u.writes, []);
		assert.equal(u.read("data.json"), u.settings);
	});
}

test("failed manifest write restores both files and preserves the settings", async () => {
	const u = await updateDevice();
	u.fail((name, content) => name === "manifest.json" && content === u.payloads["manifest.json"]);
	const release = await u.updater.check();
	await assert.rejects(u.updater.install(release), /previous build was restored/);
	assert.equal(u.read("main.js"), u.previous.main);
	assert.equal(u.read("manifest.json"), u.previous.manifest);
	assert.equal(u.read("data.json"), u.settings);
});

test("a restart after an interruption between the two file writes restores the previous build", async () => {
	const u = await updateDevice();
	const manifest = u.previous.manifest;
	fs.writeFileSync(path.join(u.folder, "main.js"), u.payloads["main.js"]);
	fs.writeFileSync(path.join(u.folder, "fork-update-backup.json"), JSON.stringify({
		previous: u.previous, pending: true,
		target: checksum(JSON.stringify({ manifest: u.payloads["manifest.json"], main: u.payloads["main.js"] })),
	}));
	const restarted = await u.f.restart(u.current);
	assert.equal(restarted.notes, undefined, "sync waits for the restored code to be loaded");
	assert.equal(u.read("main.js"), u.previous.main);
	assert.equal(u.read("manifest.json"), manifest);
	assert.equal(u.read("data.json"), u.settings);
	assert.ok(u.f.notices.some(message => message.includes("previous build was restored")));
	assert.equal(JSON.parse(u.read("fork-update-backup.json")).pending, false);
});
