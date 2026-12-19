const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const os = require("node:os");

class TFile {
	constructor(name) {
		this.path = name;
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
async function setup() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gdrive-reconnect-"));
	fs.mkdirSync(path.join(root, ".obsidian"));
	const file = new TFile(cloud.name);
	const read = f => fs.readFileSync(path.join(root, f.path), "utf8");
	const write = (text, f = file) => fs.writeFileSync(path.join(root, f.path), text);
	write(original);
	const events = {};
	const on = (name, listener) => { events[name] = listener; };
	const notices = [];
	const requests = [];
	const store = new Map();
	let now = Date.now();
	const mock = {
		Plugin, TFile, Modal: class {}, PluginSettingTab: class {}, MarkdownView: class {},
		Notice: class { constructor(message) { notices.push(message); } },
		requestUrl: async request => {
			requests.push(request);
			if (request.method === "DELETE") throw Error("Unexpected deletion");
			if (fixture.onRequest) await fixture.onRequest(request);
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
		fetch: async () => ({}), window: { FormData }, FormData, Blob, URLSearchParams, module: { exports: {} }, TextEncoder, TextDecoder, URL, setTimeout, clearTimeout,
		console: { log() {}, error() {} },
		Date: class extends Date { static now() { return now; } },
		localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
		require(name) { assert.equal(name, "obsidian"); return mock; }
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../main.js"), "utf8"), context);
	const vault = {
		on, read, cachedRead: read, getName: () => path.basename(root),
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
	async function restart() {
		const plugin = new context.module.exports.default({ vault, workspace });
		plugin.settings = { filesList: [{ ...cloud }], blacklistPaths: [], vaultId: "fake", vaultInit: true };
		plugin.cloudFiles = [file.path];
		plugin.connectedToInternet = true;
		plugin.layoutReady = true;
		plugin.attachmentTrackingInitializationComplete = true;
		await plugin.onload();
		return plugin;
	}
	const fixture = {
		file, vault, workspace, events, requests, notices, restart, write, remote: { ...cloud },
		read: () => read(file), tick: () => { now += 6000; }, plugin: await restart()
	};
	return fixture;
}

test("typing while Drive media is in flight survives an automatic refresh", async () => {
	const f = await setup();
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
	const f = await setup();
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

test("failed content upload retries the same newly created Drive file", async () => {
	const f = await setup();
	f.plugin.settings.filesList = [];
	f.plugin.cloudFiles = [];
	f.plugin.connectedToInternet = false;
	f.write("offline new note");
	await f.events.modify(f.file);
	f.plugin.connectedToInternet = true;
	f.onRequest = r => { if (r.method === "PATCH") throw Error("network lost"); };
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	assert.ok(f.plugin.notes.protectedPath(f.file.path));
	f.onRequest = null;
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	assert.deepEqual(f.requests.map(r => r.method), ["POST", "PATCH", "PATCH"]);
	assert.equal(f.plugin.notes.protectedPath(f.file.path), false);
});

test("a concurrent Drive edit pauses automatic transfers in both directions", async () => {
	const f = await setup();
	f.write("mine");
	await f.events.modify(f.file);
	f.remote.modifiedTime = "2027-01-01T00:00:00Z";
	f.tick();
	await f.plugin.checkAndEmptySyncQueue();
	await f.plugin.getLatestContent(f.file);
	assert.deepEqual(f.requests.map(r => r.method), ["GET"]);
	assert.equal(f.read(), "mine");
	assert.ok(f.notices.some(message => message.includes("paused")));
});

test("a clean note can still download without uploading it back", async () => {
	const f = await setup();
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
