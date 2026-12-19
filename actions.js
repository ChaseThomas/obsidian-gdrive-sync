import { requestUrl } from "obsidian";

const newError = (actionName, err) => {
	return new Error(`ERROR: Unable to complete action: - ${actionName} => ${err.name} - ${err.message} - ${err.stack}`)
}

// Keep all pages local until Drive has confirmed a complete result.
const listDriveFiles = async (accessToken, query, fileFields, orderBy) => {
	const params = new URLSearchParams({
		fields: "nextPageToken,incompleteSearch,files(" + fileFields + ")",
		pageSize: "1000",
	});
	if (query) params.set("q", query);
	if (orderBy) params.set("orderBy", orderBy);

	const files = [];
	const seenTokens = new Set();
	do {
		const { json } = await requestUrl({
			url: "https://www.googleapis.com/drive/v3/files?" + params.toString(),
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
		});
		if (!Array.isArray(json?.files) || json.incompleteSearch) {
			throw new Error("Drive returned an incomplete file listing");
		}
		for (const file of json.files) {
			if (!file || typeof file.id !== "string" || typeof file.name !== "string") {
				throw new Error("Drive returned an invalid entry in the file listing");
			}
			files.push(file);
		}
		const nextPageToken = json.nextPageToken;
		if (!nextPageToken) return files;
		if (typeof nextPageToken !== "string" || seenTokens.has(nextPageToken)) {
			throw new Error("Drive returned an invalid pagination token");
		}
		seenTokens.add(nextPageToken);
		params.set("pageToken", nextPageToken);
	} while (true);
};

const findNotesByPath = (accessToken, folder, path) => {
	const escapeQuery = value => value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
	return listDriveFiles(accessToken,
		"trashed = false and '" + escapeQuery(folder) + "' in parents and name = '" + escapeQuery(path) + "'",
		"id,name,modifiedTime");
};

const reserveNoteId = async (accessToken) => {
	const { json } = await requestUrl({
		url: "https://www.googleapis.com/drive/v3/files/generateIds?count=1&space=drive",
		headers: { Authorization: `Bearer ${accessToken}` },
	});
	if (typeof json?.ids?.[0] !== "string") throw Error("Drive did not reserve an ID");
	return json.ids[0];
};

const createNote = async (accessToken, folder, path, id, text) => {
	let boundary = "obsidian-" + id;
	while (text.includes(boundary)) boundary += "-";
	const body = [
		"--" + boundary,
		"Content-Type: application/json; charset=UTF-8",
		"",
		JSON.stringify({ id, name: path, parents: [folder], mimeType: "text/markdown" }),
		"--" + boundary,
		"Content-Type: text/markdown; charset=UTF-8",
		"",
		text,
		"--" + boundary + "--",
		"",
	].join("\r\n");
	return requestUrl({
		url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id%2Cname%2CmodifiedTime",
		method: "POST",
		contentType: "multipart/related; boundary=" + boundary,
		headers: { Authorization: `Bearer ${accessToken}` },
		body: new TextEncoder().encode(body).buffer,
		throw: false,
	});
};

const getVaultId = async (accessToken, vault, root = null) => {
	const folders = await getFoldersList(accessToken, root);
	return folders.find(folder => folder.name === vault)?.id ?? "NOT FOUND";
};

/** @param {string | null} [parentId] */
const uploadFile = async (
	accessToken,
	fileName,
	buffer = null,
	parentId = null
) => {
	try {
		const response = await requestUrl({
			url: "https://www.googleapis.com/drive/v3/files?uploadType=multipart",
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			contentType: "application/json",
			body: JSON.stringify({
				//mimeType: "text/pain",
				name: fileName,
				parents: parentId ? [parentId] : [],
			}),
		}).catch((e) => console.log(e));
		var id = response.json.id;
		if (buffer) {
			// upload the metadata
			await requestUrl({
				url: `https://www.googleapis.com/upload/drive/v3/files/${id}`,
				method: "PATCH",
				headers: {
					Authorization: `Bearer ${accessToken}`,
					Accept: "application/json",
				},
				contentType: "application/json",
				body: buffer,
			}).catch((e) => console.log(e));
		}
		return id;
	} catch (err) {
		console.log(err);
		throw newError("uploadFile", err);

	}
};

/** @param {ArrayBuffer | null} [buffer] */
const modifyFile = async (accessToken, fileId, buffer) => {
	try {
		var res = await requestUrl({
			url: `https://www.googleapis.com/upload/drive/v3/files/${fileId}?fields=id%2CmodifiedTime`,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			contentType: "application/json",
			body: buffer,
		});
		return res;
	} catch (err) {
		console.log(err);
		throw newError("modifyFile", err);

	}
};
const renameFile = async (accessToken, fileId, newName) => {
	try {
		const response = await requestUrl({
			url: `https://www.googleapis.com/drive/v3/files/${fileId}`,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			contentType: "application/json",
			body: JSON.stringify({
				name: newName,
			}),
		}).catch((e) => console.log(e));
		var id = response.json.id;
		return id;
	} catch (err) {
		console.log(err);
		throw newError("renameFile", err)

	}
};

const trashFile = async (accessToken, id, hash, version) => {
	const result = await requestUrl({
		url: "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "?fields=id,trashed",
		method: "PATCH",
		headers: { Authorization: "Bearer " + accessToken },
		contentType: "application/json",
		body: JSON.stringify({ trashed: true, appProperties: {
			obsidianDeletedHash: hash, obsidianDeletedVersion: version,
		} }),
	});
	if (result.json?.id !== id || result.json.trashed !== true) throw Error("Drive did not confirm trash");
};

const uploadFolder = async (accessToken, foldername, rootId = null) => {
	try {
		const response = await requestUrl({
			url: "https://www.googleapis.com/drive/v3/files?uploadType=multipart",
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			contentType: "application/json",
			body: JSON.stringify({
				mimeType: "application/vnd.google-apps.folder",
				name: foldername,
				parents: rootId ? [rootId] : [],
			}),
		}).catch((e) => console.log(e));

		var id = response.json.id;
		return id;
	} catch (err) {
		console.log(err);
		throw newError("uploadFolder", err);
	}
};

const getFilesList = async (accessToken, vault) => {
	if (!vault || vault === "NOT FOUND") throw new Error("No Drive vault selected");
	return listDriveFiles(accessToken, "trashed = false and '" + vault + "' in parents",
		"name,modifiedTime,mimeType,id,sha256Checksum,version");
};

const getFoldersList = async (accessToken, vault = null) => {
	const query = "trashed = false and mimeType = 'application/vnd.google-apps.folder'" +
		(vault != null ? " and '" + vault + "' in parents" : "");
	return listDriveFiles(accessToken, query, "name,id", "createdTime");
};

const getFile = async (accessToken, fileId) => {
	try {
		const responseBuffer = await requestUrl({
			url:
				"https://www.googleapis.com/drive/v3/files/" +
				fileId +
				"?alt=media",

			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
			},
		});
		const responseName = await requestUrl({
			url: "https://www.googleapis.com/drive/v3/files/" + fileId,
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
			},
		});
		return [responseName.json.name, responseBuffer.arrayBuffer];
	} catch (err) {
		console.log(err);
		throw newError("getFile", err);
	}
};

const getFileInfo = async (accessToken, id) => {
	try {
		const response = await requestUrl({
			url:
				`https://www.googleapis.com/drive/v3/files/${id}?fields=modifiedTime%2Cname%2Cid%2CmimeType%2Ctrashed%2Cparents%2CexplicitlyTrashed%2CappProperties%2Csha256Checksum%2Cversion`
			,
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
		});
		return response;
	} catch (err) {
		console.log(err);
		throw newError("getFileInfo", err);
	}
};

export {
	findNotesByPath,
	reserveNoteId,
	createNote,
	getVaultId,
	getFilesList,
	getFoldersList,
	uploadFile,
	uploadFolder,
	getFile,
	renameFile,
	trashFile,
	modifyFile,
	getFileInfo
};
