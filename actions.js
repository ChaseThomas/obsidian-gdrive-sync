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

const deleteFile = async (accessToken, fileId) => {
	try {
		const response = await requestUrl({
			url: `https://www.googleapis.com/drive/v3/files/${fileId}`,
			method: "DELETE",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: "application/json",
			},
			contentType: "application/json",
		})
		if (response.status == 404) {
			return false;
		} else {
			return true;
		}
	} catch (err) {
		if (err.status == 404) {
			return false
		}
		console.log(err);
		throw newError("deleteFile", err);
	}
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
		"name,modifiedTime,mimeType,id");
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
				`https://www.googleapis.com/drive/v3/files/${id}?fields=modifiedTime%2Cname%2Cid%2CmimeType`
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
	getVaultId,
	getFilesList,
	getFoldersList,
	uploadFile,
	uploadFolder,
	getFile,
	renameFile,
	deleteFile,
	modifyFile,
	getFileInfo
};
