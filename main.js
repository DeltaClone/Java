// Loads the game, installs the prepared resources and the player's saved
// files in its virtual filesystem, then starts it and keeps saving the
// player's files in the browser's storage (OPFS). A service worker (sw.js)
// keeps the large files for later visits.
import "./audio.js"; // before the game's glue, which keeps the AudioContext it finds

const ROOT = ".local/horizon-client/26.3";
const status = document.getElementById("status");
const importsUI = document.getElementById("imports");
// An Isolated Web App (`isolated-app://`): its files come from a signed web
// bundle, which is the version and the cache both, and it is cross-origin
// isolated already. Nothing is fetched by a hash, and no service worker is
// needed to give the page its isolation headers.
const bundled = location.protocol === "isolated-app:";

// Whether this browser can draw the game; says why not on the page.
async function webgpu() {
    if (!navigator.gpu) {
        status.textContent = `Horizon needs WebGPU, which this browser doesn't offer.`;
        return false;
    }
    if (!(await navigator.gpu.requestAdapter().catch(() => null))) {
        status.textContent = "Horizon needs WebGPU, and this browser offers it but found no GPU to use " +
            `(it may be switched off, or the graphics driver not supported).`;
        return false;
    }
    return true;
}

// Starts the service worker and, on a first visit, waits briefly for it to
// take over the page, so the large files it fetches are kept.
// A host that sends no isolation headers (a static host) gets them from the
// service worker: once it is active, a reload through it makes the page
// isolated. That also covers a first install slower than the wait and a hard
// reload, which skips the worker (it never takes over that page).
async function cacheWorker() {
    // The bundle is served from `isolated-app://`, which is cross-origin
    // isolated by itself: no headers to add, nothing to keep between visits.
    if (bundled) return;
    const workers = navigator.serviceWorker;
    if (!workers) return;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let active = false;
    try {
        await workers.register("sw.js");
        if (!workers.controller) {
            await Promise.race([
                new Promise((resolve) => workers.addEventListener("controllerchange", resolve, { once: true })),
                wait(3000),
            ]);
        }
        active = !!workers.controller ||
            (!window.crossOriginIsolated && !!(await Promise.race([workers.ready, wait(30000)]))?.active);
    } catch (e) {
        console.warn(`Horizon: no service worker, files won't be kept for later visits: ${e}`);
        return;
    }
    if (!window.crossOriginIsolated && active && !sessionStorage.getItem("horizon-isolating")) {
        sessionStorage.setItem("horizon-isolating", "1");
        location.reload();
        await new Promise(() => {});
    }
    sessionStorage.removeItem("horizon-isolating");
}

// The large files' and the page's scripts' addresses with their content hash
// (build.json), which the service worker keeps them by. Every file that must
// match the WebAssembly is asked for by its hash, so a browser or CDN cache
// that kept an older one (only the wasm's address changed) can't pair it with
// this build's module.
async function versioned() {
    // The signed bundle is the cache, and its version is the app's: every
    // entry is the plain path the game asks for.
    if (bundled) {
        globalThis.horizonWorkerScript = "worker.js";
        return {
            wasm: "pkg/horizon-client_bg.wasm", boot: "fs/boot.tar.gz",
            glue: "./pkg/horizon-client.js", manifest: "fs/manifest.txt",
        };
    }
    const files = await fetch("build.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    const at = (path) => (files[path] ? `${path}?v=${files[path]}` : path);
    // The workers load the same glue as the page (horizon-os's workers.rs).
    const glue = files["pkg/horizon-client.js"];
    globalThis.horizonWorkerScript = glue ? `worker.js?v=${files["worker.js"] ?? ""}&glue=${glue}` : "worker.js";
    return { wasm: at("pkg/horizon-client_bg.wasm"), boot: at("fs/boot.tar.gz"), glue: `./${at("pkg/horizon-client.js")}`,
        manifest: at("fs/manifest.txt") };
}

async function download(url, label) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
    const total = Number(response.headers.get("Content-Length")) || 0;
    let received = 0;
    const counted = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            received += chunk.length;
            if (total) status.textContent = `${label} ${Math.round((received / total) * 100)}%`;
            controller.enqueue(chunk);
        },
    }));
    return counted;
}

// The player's files (options, saves) live under this folder of the
// origin's private file system, laid out as in the virtual filesystem. Where
// that is refused, in IndexedDB instead, one record per path.
async function savedRoot() {
    try {
        return await (await navigator.storage.getDirectory()).getDirectoryHandle("horizon", { create: true });
    } catch (e) {
        try {
            return await idbOpen();
        } catch (e2) {
            console.warn(`Horizon: no browser storage, nothing will be saved: ${e}; ${e2}`);
            return null;
        }
    }
}

function idbRequest(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function idbOpen() {
    const request = indexedDB.open("horizon", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    return idbRequest(request);
}

// A path's record: { data, modified } for a file, { data: null } for a folder.
async function idbLoad(glue, db) {
    const files = db.transaction("files").objectStore("files");
    const [paths, records] = await Promise.all([idbRequest(files.getAllKeys()), idbRequest(files.getAll())]);
    // In key order: a folder before what it holds.
    paths.forEach((path, i) => {
        const { data, modified } = records[i];
        if (data) glue.horizon_install_saved_file(path, data, modified);
        else glue.horizon_install_saved_dir(path);
    });
    return records.filter((r) => r.data).length;
}

async function idbApply(db, path, kind, data) {
    const transaction = db.transaction("files", "readwrite");
    const files = transaction.objectStore("files");
    if (kind !== "dir") files.delete(IDBKeyRange.bound(`${path}/`, `${path}/\uffff`));
    if (kind === "gone") files.delete(path);
    else files.put(kind === "file" ? { data, modified: Date.now() } : { data: null }, path);
    await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
}

async function loadSaved(glue, dir, path) {
    if (dir instanceof IDBDatabase) return idbLoad(glue, dir);
    let files = 0;
    for await (const [name, handle] of dir.entries()) {
        const at = `${path}/${name}`;
        if (handle.kind === "directory") {
            glue.horizon_install_saved_dir(at);
            files += await loadSaved(glue, handle, at);
        } else {
            const file = await handle.getFile();
            glue.horizon_install_saved_file(at, new Uint8Array(await file.arrayBuffer()), file.lastModified);
            files += 1;
        }
    }
    return files;
}

// The folder holding `parts`, made when `create`; null when it's missing.
async function folder(root, parts, create) {
    let dir = root;
    for (const part of parts) {
        try {
            dir = await dir.getDirectoryHandle(part, { create });
        } catch (e) {
            if (create && e.name === "TypeMismatchError") {
                // A file where a folder goes now.
                await dir.removeEntry(part);
                dir = await dir.getDirectoryHandle(part, { create });
            } else if (e.name === "NotFoundError") {
                return null;
            } else {
                throw e;
            }
        }
    }
    return dir;
}

async function apply(root, path, kind, data) {
    if (root instanceof IDBDatabase) return idbApply(root, path, kind, data);
    const parts = path.split("/").filter(Boolean);
    if (kind === "gone") {
        const dir = await folder(root, parts.slice(0, -1), false);
        await dir?.removeEntry(parts.at(-1), { recursive: true }).catch((e) => {
            if (e.name !== "NotFoundError") throw e;
        });
    } else if (kind === "file") {
        const dir = await folder(root, parts.slice(0, -1), true);
        const name = parts.at(-1);
        let handle;
        try {
            handle = await dir.getFileHandle(name, { create: true });
        } catch (e) {
            if (e.name !== "TypeMismatchError") throw e;
            // A folder where a file goes now.
            await dir.removeEntry(name, { recursive: true });
            handle = await dir.getFileHandle(name, { create: true });
        }
        // Written to a scratch file and swapped in on close: never half a file.
        const writable = await handle.createWritable();
        await writable.write(data);
        await writable.close();
    } else {
        if (kind === "cleardir") {
            const dir = await folder(root, parts.slice(0, -1), false);
            await dir?.removeEntry(parts.at(-1), { recursive: true }).catch(() => {});
        }
        await folder(root, parts, true);
    }
}

// Saves what the game changed since the last time, one batch at a time.
let saving = null;
function saveChanges(glue, root) {
    saving ??= (async () => {
        for (const [path, kind, data] of glue.horizon_take_changes()) {
            try {
                await apply(root, path, kind, data);
            } catch (e) {
                console.error(`Horizon: could not save ${path}: ${e}`);
            }
        }
    })().finally(() => {
        saving = null;
    });
    return saving;
}

// The game's glue, its module and the resources, from the server.
async function served() {
    await cacheWorker();
    // The game's threads share memory, which browsers allow only on a
    // cross-origin isolated page.
    if (!window.crossOriginIsolated) throw new Error("the page can't share memory with the game's threads");
    const files = await versioned();
    status.textContent = "Loading the game…";
    // The resources download and unpack while the module downloads and
    // compiles (a first visit waited for one, then the other).
    const tar = download(files.boot, "Downloading resources")
        .then((gz) => new Response(gz.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const manifest = fetch(files.manifest).then((r) => r.text());
    // A failure while the module loads leaves these unread: not unhandled.
    tar.catch(() => {});
    manifest.catch(() => {});
    const glue = await import(files.glue);
    globalThis.horizon = glue; // horizon.horizon_status() and the like, from the console
    // Runs the game's main, which only registers the game to start.
    await glue.default({ module_or_path: files.wasm });
    return { glue, tar: new Uint8Array(await tar), manifest: await manifest, base: "fs/res/" };
}

async function main() {
    if (!(await webgpu())) return;
    const { glue, tar, manifest, base } = await served();
    status.textContent = "Installing resources…";
    const t0 = performance.now();
    const installed = glue.horizon_install_tar(ROOT, tar);
    glue.horizon_install_manifest(ROOT, base, manifest);
    console.log(`Horizon: ${installed} files installed in ${Math.round(performance.now() - t0)} ms`);

    const root = await savedRoot();
    if (root) {
        const t1 = performance.now();
        const saved = await loadSaved(glue, root, "");
        console.log(`Horizon: ${saved} saved files loaded in ${Math.round(performance.now() - t1)} ms`);
        setInterval(() => saveChanges(glue, root), 2000);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) saveChanges(glue, root);
        });
        addEventListener("pagehide", () => saveChanges(glue, root));
    }
    importer = { glue, root };
    importsUI.hidden = false;

    status.textContent = "Loading resources…";
    // Let the status paint before the game blocks the page while it loads.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    status.textContent = "";
    // The game's command-line arguments, from the address: ?args=--world%20T
    const args = (new URLSearchParams(location.search).get("args") ?? "").split(" ").filter(Boolean);
    try {
        glue.horizon_start(args);
    } catch (e) {
        // winit leaves Rust's stack by throwing once its event loop is set up.
        if (!String(e).includes("Using exceptions for control flow")) throw e;
    }
}

// Importing the player's own worlds, resource packs and shader packs. The
// game reads them from the same virtual filesystem it saves to, so the page
// writes them there (and to the browser's storage), and the game's own menus
// list them: Single Player for a world, Options for the packs.
let importer = null;
let noteTimer = 0;
let dragDepth = 0;

const importNote = document.getElementById("import-note");
const importToggle = document.getElementById("import-toggle");
const importButtons = [document.getElementById("import-files"), document.getElementById("import-folder")];
const filePicker = document.getElementById("import-picker");
const folderPicker = document.getElementById("import-folder-picker");
const utf8 = new TextDecoder();
const IMPORT_OPEN = "horizon.imports.open";

// The bar is a small tab unless the player leaves it open, so the title screen
// keeps its own corner; the choice is remembered.
function importOpen(open, remember = true) {
    importsUI.classList.toggle("collapsed", !open);
    importToggle.textContent = open ? "▾ Import" : "▸ Import";
    importToggle.setAttribute("aria-expanded", String(open));
    if (remember) {
        try {
            localStorage.setItem(IMPORT_OPEN, open ? "1" : "0");
        } catch (e) {
            // Storage can be refused; the bar still works for this visit.
        }
    }
}
function storedImportOpen() {
    try {
        return localStorage.getItem(IMPORT_OPEN) === "1";
    } catch (e) {
        return false;
    }
}
// In a world the mouse is captured and the menu is the game's: the bar would
// sit over it with a cursor the player can't see.
const syncPlaying = () => document.body.classList.toggle("playing", !!document.pointerLockElement);
document.addEventListener("pointerlockchange", syncPlaying);
syncPlaying();
importOpen(storedImportOpen(), false);


function note(text, error = false) {
    importNote.textContent = text;
    importNote.classList.toggle("error", error);
    importNote.classList.add("show");
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => importNote.classList.remove("show"), error ? 12000 : 8000);
}

// A path from an archive or a folder: no `..`, no leading slash, `/` between.
function cleanPath(name) {
    const kept = [];
    for (const part of String(name).replace(/\\/g, "/").split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") kept.pop();
        else kept.push(part);
    }
    return kept.join("/");
}

function packName(name) {
    const cleaned = String(name ?? "")
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
        .replace(/^[.\s]+|[.\s]+$/g, "")
        .slice(0, 80);
    return cleaned || "Imported";
}

// The central directory of a .zip: each file's name, compression method and
// compressed bytes. Sizes live there, so data descriptors need no handling.
function zipEntries(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const signature = (at) => (at >= 0 && at + 4 <= bytes.length ? view.getUint32(at, true) : 0);
    let eocd = -1;
    for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); at--) {
        if (signature(at) === 0x06054b50) {
            eocd = at;
            break;
        }
    }
    if (eocd < 0) throw new Error("not a .zip file");
    let at = view.getUint32(eocd + 16, true);
    const count = view.getUint16(eocd + 10, true);
    const entries = [];
    for (let i = 0; i < count; i++) {
        if (signature(at) !== 0x02014b50) throw new Error("damaged .zip file");
        const flags = view.getUint16(at + 8, true);
        const method = view.getUint16(at + 10, true);
        const compressed = view.getUint32(at + 20, true);
        const size = view.getUint32(at + 24, true);
        const nameLength = view.getUint16(at + 28, true);
        const extraLength = view.getUint16(at + 30, true);
        const commentLength = view.getUint16(at + 32, true);
        const local = view.getUint32(at + 42, true);
        const name = cleanPath(utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength)));
        at += 46 + nameLength + extraLength + commentLength;
        if (!name) continue;
        if (flags & 1) throw new Error(`${name} is encrypted; password-protected .zip files aren't supported`);
        if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) {
            throw new Error("the .zip file is too large (ZIP64 isn't supported)");
        }
        if (signature(local) !== 0x04034b50) throw new Error("damaged .zip file");
        const dataAt = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        if (dataAt < 0 || dataAt + compressed > bytes.length) throw new Error("damaged .zip file");
        entries.push({ name, method, data: bytes.subarray(dataAt, dataAt + compressed) });
    }
    return entries;
}

async function unzipEntry(entry) {
    if (entry.method === 0) return entry.data;
    if (entry.method !== 8) throw new Error(`${entry.name}: unsupported compression method ${entry.method}`);
    if (typeof DecompressionStream !== "function") throw new Error("this browser cannot unpack .zip files");
    const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Which kind of thing a set of files is, and the folder inside it that holds
// the thing: a world (level.dat), a resource pack (pack.mcmeta), Horizon's own
// shader pack (horizon-shaders.toml) or a classic one (a shaders/ folder).
function classify(names) {
    const dirs = new Set([""]);
    for (const name of names) {
        const parts = name.split("/");
        for (let depth = 1; depth <= 2 && depth < parts.length; depth++) {
            dirs.add(parts.slice(0, depth).join("/"));
        }
    }
    let best = null;
    for (const dir of dirs) {
        const inDir = (rel) => names.includes(dir ? `${dir}/${rel}` : rel);
        const under = (rel) => names.some((name) => name.startsWith(dir ? `${dir}/${rel}/` : `${rel}/`));
        let kind = null;
        if (inDir("level.dat")) kind = "world";
        else if (inDir("pack.mcmeta")) kind = "pack";
        else if (inDir("horizon-shaders.toml")) kind = "shader";
        else if (under("shaders")) kind = "classic";
        if (!kind) continue;
        const depth = dir ? dir.split("/").length : 0;
        if (!best || depth < best.depth) best = { kind, prefix: dir, depth };
    }
    return best;
}

async function uniqueName(dir, name, withExtension) {
    if (!importer?.root || importer.root instanceof IDBDatabase) return name;
    const taken = async (candidate) => (await folder(importer.root, [dir, candidate], false)) !== null;
    if (!(await taken(name))) return name;
    const dot = withExtension ? name.lastIndexOf(".") : -1;
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    for (let i = 2; i < 100; i++) {
        const candidate = `${stem} (${i})${extension}`;
        if (!(await taken(candidate))) return candidate;
    }
    return `${stem} (${Date.now()})${extension}`;
}

async function installFile(path, bytes) {
    importer.glue.horizon_install_saved_file(path, bytes, Date.now());
    if (!importer.root) return;
    try {
        // Kept in the browser's storage now: an imported file isn't one the
        // game wrote, so it never enters the change log the interval saves.
        await apply(importer.root, path, "file", bytes);
    } catch (e) {
        console.warn(`Horizon: could not save ${path}: ${e}`);
    }
}

async function installTree(target, prefix, items, read) {
    let files = 0;
    for (const item of items) {
        if (prefix && !item.name.startsWith(`${prefix}/`)) continue;
        const rel = prefix ? item.name.slice(prefix.length + 1) : item.name;
        if (!rel || rel === ".DS_Store" || rel.startsWith("__MACOSX/")) continue;
        await installFile(`${target}/${rel}`, await read(item));
        if (++files % 50 === 0) note(`Importing... ${files} files`);
    }
    return files;
}

async function importFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".hshader")) {
        const name = await uniqueName("shaderpacks", packName(file.name), true);
        await installFile(`/shaderpacks/${name}`, bytes);
        return `shader pack ${name}`;
    }
    let zip;
    try {
        zip = zipEntries(bytes);
    } catch (e) {
        if (lower.endsWith(".zip") || lower.endsWith(".mcworld")) throw e;
        throw new Error("only .zip, .mcworld and .hshader files can be imported");
    }
    const found = classify(zip.map((entry) => entry.name));
    if (!found) throw new Error("no level.dat, pack.mcmeta, shaders/ or horizon-shaders.toml inside");
    const stem = packName(file.name.replace(/\.(zip|mcworld)$/i, ""));
    if (found.kind === "world") {
        const name = await uniqueName("saves", packName(found.prefix ? found.prefix.split("/").at(-1) : stem), false);
        const count = await installTree(`/saves/${name}`, found.prefix, zip, unzipEntry);
        if (!count) throw new Error("the world archive is empty");
        return `world ${name}`;
    }
    if (found.kind === "pack" && !found.prefix) {
        const filename = lower.endsWith(".zip") ? packName(file.name) : `${stem}.zip`;
        const name = await uniqueName("resourcepacks", filename, true);
        await installFile(`/resourcepacks/${name}`, bytes);
        return `resource pack ${name}`;
    }
    if (found.kind === "classic" && !found.prefix && lower.endsWith(".zip")) {
        const name = await uniqueName("shaderpacks", packName(file.name), true);
        await installFile(`/shaderpacks/${name}`, bytes);
        return `shader pack ${name}`;
    }
    const dir = found.kind === "pack" ? "resourcepacks" : "shaderpacks";
    const kind = found.kind === "pack" ? "resource pack" : "shader pack";
    const name = await uniqueName(dir, packName(found.prefix ? found.prefix.split("/").at(-1) : stem), false);
    const count = await installTree(`/${dir}/${name}`, found.prefix, zip, unzipEntry);
    if (!count) throw new Error("the archive is empty");
    return `${kind} ${name}`;
}

async function importFiles(files) {
    const results = [];
    for (let i = 0; i < files.length; i++) {
        note(`Importing ${files[i].name} (${i + 1}/${files.length})...`);
        try {
            results.push(await importFile(files[i]));
        } catch (e) {
            throw new Error(`${files[i].name}: ${e.message}`);
        }
    }
    return results;
}

async function importEntries(entries) {
    const found = classify(entries.map((entry) => entry.name));
    if (!found) throw new Error("no world, resource pack or shader pack found");
    const fallback = packName(entries[0]?.name.split("/")[0] ?? "Imported");
    const name = packName(found.prefix ? found.prefix.split("/").at(-1) : fallback);
    const dir = found.kind === "world" ? "saves" : found.kind === "pack" ? "resourcepacks" : "shaderpacks";
    const kind = found.kind === "world" ? "world" : found.kind === "pack" ? "resource pack" : "shader pack";
    const unique = await uniqueName(dir, name, false);
    const count = await installTree(`/${dir}/${unique}`, found.prefix, entries, (entry) => Promise.resolve(entry.bytes));
    if (!count) throw new Error(`the ${kind} folder is empty`);
    return `${kind} ${unique}`;
}

async function folderEntries(files) {
    const entries = [];
    for (const file of files) {
        entries.push({ name: cleanPath(file.webkitRelativePath || file.name), bytes: new Uint8Array(await file.arrayBuffer()) });
    }
    return entries;
}

function entryFile(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function walkEntry(entry, parent, out) {
    const at = parent ? `${parent}/${entry.name}` : entry.name;
    if (entry.isFile) {
        const file = await entryFile(entry);
        out.push({ name: cleanPath(at), bytes: new Uint8Array(await file.arrayBuffer()) });
    } else if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {
            const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
            if (!batch.length) break;
            for (const child of batch) await walkEntry(child, at, out);
        }
    }
}

async function importDropped(entries) {
    const results = [];
    for (const entry of entries) {
        if (entry.isDirectory) {
            const collected = [];
            await walkEntry(entry, "", collected);
            results.push(await importEntries(collected));
        } else if (entry.isFile) {
            results.push(await importFile(await entryFile(entry)));
        }
    }
    return results;
}

async function runImport(what, task) {
    if (!importer) {
        note("The game is still loading...", true);
        return;
    }
    importButtons.forEach((button) => { button.disabled = true; });
    note(what);
    try {
        const results = await task();
        note(`Imported ${results.join(", ")}. Worlds show under Single Player; packs under Options.`);
    } catch (e) {
        console.error(e);
        note(`Import failed: ${e.message}`, true);
    } finally {
        importButtons.forEach((button) => { button.disabled = false; });
    }
}

document.getElementById("import-files").addEventListener("click", () => filePicker.click());
document.getElementById("import-folder").addEventListener("click", () => folderPicker.click());
importToggle.addEventListener("click", () => importOpen(importsUI.classList.contains("collapsed")));
// The game's own menus ask for the bar (the title screen's Import button); the
// click that asked is the gesture the file picker needs.
addEventListener("horizon-import", () => {
    importOpen(true);
    if (!importer) {
        note("The game is still loading...", true);
        return;
    }
    try {
        filePicker.showPicker();
    } catch (e) {
        filePicker.click();
    }
});
filePicker.addEventListener("change", () => {
    const files = [...filePicker.files];
    filePicker.value = "";
    if (files.length) void runImport("Importing files...", () => importFiles(files));
});
folderPicker.addEventListener("change", () => {
    const files = [...folderPicker.files];
    folderPicker.value = "";
    if (files.length) void runImport("Importing folder...", async () => [await importEntries(await folderEntries(files))]);
});
document.addEventListener("dragenter", (event) => {
    if (!importer || !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    document.body.classList.add("dropping");
});
document.addEventListener("dragover", (event) => {
    if (importer) event.preventDefault();
});
document.addEventListener("dragleave", () => {
    if (dragDepth === 0) return;
    if (--dragDepth === 0) document.body.classList.remove("dropping");
});
document.addEventListener("drop", (event) => {
    if (!importer || !event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth = 0;
    document.body.classList.remove("dropping");
    // Read the entries now: a dropped item's data is only there during the event.
    const entries = [...(event.dataTransfer?.items ?? [])].map((item) => item.webkitGetAsEntry?.()).filter(Boolean);
    const files = [...(event.dataTransfer?.files ?? [])];
    void runImport("Importing dropped files...", () => (entries.length ? importDropped(entries) : importFiles(files)));
});

// From the console, for a file that came from elsewhere: horizonImport.files().
globalThis.horizonImport = {
    files: importFiles,
    folder: async (files) => [await importEntries(await folderEntries(files))],
    entries: async (entries) => [await importEntries(entries)],
};

main().catch((e) => {
    console.error(e);
    // The game's workers share memory, which browsers allow only on a
    // cross-origin isolated page.
    const isolation = window.crossOriginIsolated ? "" :
        "\n\nThe page isn't cross-origin isolated: its server must send " +
        "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp.";
    status.textContent = `Horizon could not start:\n${e}${isolation}`;
});
