/**
 * Titanium SDK
 * Copyright TiDev, Inc. 04/07/2022-Present. All Rights Reserved.
 * Licensed under the terms of the Apache Public License
 * Please see the LICENSE included with this distribution for details.
 *
 * Hot reload server. Watches the project and pushes the changed files to the running app.
 *
 * Frame format, in both directions:
 *   uint32 (big endian) header length | header (UTF-8 JSON) | body (header.size bytes, optional)
 *
 * Messages:
 *   app -> cli  { t: 'hello', v, token, app, platform, manifest }
 *   cli -> app  { t: 'reject', reason }   The app must not connect again.
 *   cli -> app  { t: 'patch', id, action, reset, manifest, files: [ { path, hash, size } ], removed, index, size }
 *               `index` is the new content of the require index. null deletes the override of the index.
 *               The app keeps its index when the field is absent.
 *   app -> cli  { t: 'ack', id, ok, error }
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8325;

// Resource sub folders that hold files for one platform only.
const PLATFORM_DIRS = [ 'android', 'iphone', 'ipad', 'ios', 'windows', 'mobileweb', 'blackberry', 'tizen' ];

// Alloy files that change the output of every controller.
const ALLOY_FULL_COMPILE_FILES = [ 'app/styles/app.tss', 'app/config.json', 'app/alloy.js' ];

// File types that the require index of the app lists.
const INDEX_FILE_REGEXP = /\.(js|cjs|json)$/i;

// File types that the app can load from the override directory. The app reads all other files,
// for example images, from the app package only.
const RELOAD_FILE_REGEXP = INDEX_FILE_REGEXP;

// Characters that a runtime path must not contain. Android decodes "%" escapes when it opens a file,
// so "%2e%2e" turns into "..". The other characters are separators or URI syntax on some platform.
// Must match the check in client.js.
// oxlint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS_REGEXP = /[%\\:?#\x00-\x1f]/;

// Alloy source files that the compiler turns into JS or JSON files.
const ALLOY_SOURCE_REGEXP = /\.(js|cjs|json|xml|tss)$/i;

// Alloy directories that the compiler copies to the "i18n" and "platform" directories of the project.
const ALLOY_REBUILD_DIR_REGEXP = /^app\/(themes\/[^/]+\/)?(i18n|platform)\//;

// Project directories that only a build puts into the app.
const REBUILD_DIRS = [ 'i18n', 'platform', 'modules' ];

// Changes that arrive within this window go to the app as one patch.
const DEBOUNCE_MS = 150;

// A frame header from the app is small. A larger one is not from our client.
const MAX_HEADER_LENGTH = 1024 * 1024;

/**
 * Reads the value of the "--hot-reload-port" option.
 * @param {string|number} [value] the value from the command line
 * @returns {number|null} the port, the default port when no value is set, or null when the value is not a port
 */
export function parsePort(value) {
	if (value === undefined || value === null || value === '') {
		return DEFAULT_PORT;
	}
	// The CLI passes `true` when the option has no value.
	const port = typeof value === 'boolean' ? NaN : Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Tells if the app can write a runtime path into its override directory without leaving it.
 * @param {string} runtimePath path relative to "Resources", for example "lib/util.js"
 * @returns {boolean}
 */
export function isSafePath(runtimePath) {
	if (typeof runtimePath !== 'string' || !runtimePath.length || UNSAFE_PATH_CHARS_REGEXP.test(runtimePath)) {
		return false;
	}
	return runtimePath.split('/').every(segment => segment.length && segment !== '.' && segment !== '..');
}

/**
 * @param {string} runtimePath path relative to "Resources"
 * @returns {boolean} true when hot reload can send the file. A build must put the other files into the app.
 */
function isReloadable(runtimePath) {
	return RELOAD_FILE_REGEXP.test(runtimePath) && isSafePath(runtimePath);
}

/**
 * Encodes one frame.
 * @param {object} header JSON header. The function sets `size` when a body exists.
 * @param {Buffer} [body] raw bytes that follow the header
 * @returns {Buffer}
 */
export function encodeFrame(header, body) {
	if (body && body.length) {
		header.size = body.length;
	}
	const headerBuffer = Buffer.from(JSON.stringify(header), 'utf8');
	const lengthBuffer = Buffer.alloc(4);
	lengthBuffer.writeUInt32BE(headerBuffer.length, 0);
	return body && body.length
		? Buffer.concat([ lengthBuffer, headerBuffer, body ])
		: Buffer.concat([ lengthBuffer, headerBuffer ]);
}

/**
 * Splits a byte stream into frames.
 */
export class FrameParser {
	constructor() {
		this.pending = Buffer.alloc(0);
	}

	/**
	 * @param {Buffer} chunk bytes from the socket
	 * @returns {Array<{header: object, body: Buffer}>} the complete frames
	 */
	push(chunk) {
		this.pending = this.pending.length ? Buffer.concat([ this.pending, chunk ]) : chunk;
		const frames = [];
		while (this.pending.length >= 4) {
			const headerLength = this.pending.readUInt32BE(0);
			if (headerLength > MAX_HEADER_LENGTH) {
				throw new Error(`Frame header of ${headerLength} bytes is over the limit`);
			}
			if (this.pending.length < 4 + headerLength) {
				break;
			}
			const header = JSON.parse(this.pending.toString('utf8', 4, 4 + headerLength));
			const size = header.size || 0;
			const end = 4 + headerLength + size;
			if (this.pending.length < end) {
				break;
			}
			frames.push({ header, body: this.pending.subarray(4 + headerLength, end) });
			this.pending = this.pending.subarray(end);
		}
		return frames;
	}
}

/**
 * Builds the command that starts the Alloy CLI.
 * @param {string[]} args arguments for the Alloy CLI
 * @param {string} [platform] value of `process.platform`
 * @param {string} [alloyPath] path of the Alloy script, from the "ALLOY_PATH" environment variable
 * @returns {{command: string, args: string[], options: object}} arguments for spawn()
 */
export function alloyCommand(args, platform = process.platform, alloyPath = process.env.ALLOY_PATH) {
	if (alloyPath) {
		return { command: process.execPath, args: [ alloyPath, ...args ], options: {} };
	}
	if (platform === 'win32') {
		// Node.js refuses to start a ".cmd" file without a shell. Quote each argument, but not "alloy.cmd",
		// because a quoted name without a path breaks "%~dp0" in the npm script.
		const line = [ 'alloy.cmd', ...args.map(arg => `"${arg}"`) ].join(' ');
		return { command: 'cmd', args: [ '/d', '/s', '/c', `"${line}"` ], options: { windowsVerbatimArguments: true } };
	}
	return { command: 'alloy', args, options: {} };
}

export class HotReloadServer {
	/**
	 * @param {object} options options
	 * @param {string} options.projectDir path of the Titanium project
	 * @param {string} options.platform name of the platform for the Alloy compiler, for example "android"
	 * @param {string[]} [options.platformDirs] platform directories in "Resources", the last one wins.
	 *   The default is the platform name. iOS uses "iphone" and "ios".
	 * @param {object} [options.alloyConfig] more options for the Alloy compiler, for example "deploytype".
	 *   They must match the options of the build, because they change the compiled code.
	 * @param {string} options.token secret that the build wrote into the app
	 * @param {number} [options.port] TCP port
	 * @param {string} [options.host] address to listen on
	 * @param {object} [options.logger] CLI logger
	 * @param {object} [options.baseIndex] content of the "index.json" file of the build. The require()
	 * function of the app finds a file only if this index lists it. The server sends an updated index
	 * when a file is new or removed.
	 * @param {Function} [options.transform] `(runtimePath, file, content) => Buffer`. Converts the source
	 * of a changed file to the form that the build puts into the app. It throws when the source has an error.
	 */
	constructor(options) {
		this.projectDir = options.projectDir;
		this.platform = options.platform;
		this.platformDirs = options.platformDirs || [ options.platform ];
		this.alloyConfig = options.alloyConfig || {};
		this.token = options.token;
		this.port = options.port || DEFAULT_PORT;
		this.host = options.host || '127.0.0.1';
		this.logger = options.logger || console;
		this.transform = options.transform || null;
		this.baseIndex = options.baseIndex || null;
		this.sentIndex = null; // the index override that the connected apps hold, null for none
		this.resourcesDir = path.join(this.projectDir, 'Resources');
		this.alloyDir = path.join(this.projectDir, 'app');
		this.isAlloy = fs.existsSync(path.join(this.alloyDir, 'controllers'));

		this.hashCache = new Map(); // absolute path -> { mtimeMs, size, hash }
		this.baseline = new Map(); // runtime path -> hash, the state that the build put into the app
		this.current = new Map(); // runtime path -> { file, hash, size }
		this.rebuildFiles = new Map(); // project path -> signature, the files that hot reload cannot update
		this.alloySources = null; // path under "app" -> hash, the state that the build compiled
		this.recorded = false; // true after recordBaseline()
		this.changedAlloyRebuildFiles = new Set(); // changed files under "app" that hot reload cannot update
		this.manifest = '';
		this.clients = new Set();
		this.watchers = [];
		this.nextPatchId = 1;
		this.flushTimer = null;
		this.alloyRunning = false;
		this.alloyQueued = null;
	}

	/**
	 * Records the files under "app". Call this before the build runs the Alloy compiler.
	 * start() compiles the project again if one of these files changed during the build.
	 */
	recordAlloySources() {
		this.alloySources = this.isAlloy ? this.scanAlloySources() : null;
	}

	/**
	 * Records the files that the build puts into the app. Call this just before the build copies them.
	 * An edit after this call counts as a change, so the app gets it when it connects.
	 */
	recordBaseline() {
		const resources = this.scan();
		this.rebuildFiles = this.scanRebuildFiles(resources);
		this.current = this.reloadable(resources);
		this.baseline = new Map();
		for (const [ key, entry ] of this.current) {
			this.baseline.set(key, entry.hash);
		}
		this.manifest = this.computeManifest(this.current);
		this.recorded = true;
	}

	/**
	 * Opens the port, starts the watchers, and picks up the changes that the user made during the build.
	 * Without an earlier call of recordBaseline(), the current files are the baseline.
	 * @returns {Promise<void>}
	 */
	async start() {
		if (!this.recorded) {
			this.recordBaseline();
		}

		this.server = net.createServer(socket => this.onConnection(socket));
		await new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(this.port, this.host, () => {
				this.server.off('error', reject);
				resolve();
			});
		});
		this.server.on('error', err => this.logger.error(`[HotReload] ${err.message}`));

		this.watch(this.resourcesDir, () => this.scheduleFlush());
		for (const dir of REBUILD_DIRS) {
			this.watch(path.join(this.projectDir, dir), () => this.scheduleFlush());
		}
		// Watch the directory and not the file, because an editor can replace the file when it saves.
		this.watch(this.projectDir, file => file && path.basename(file) === 'tiapp.xml' && this.scheduleFlush(), false);
		if (this.isAlloy) {
			this.watch(this.alloyDir, file => this.onAlloyChange(file));
		}
		this.logger.info(`[HotReload] Server listens on ${this.host}:${this.port}`);

		// The watchers are on, so no change can get lost between the build and this comparison.
		this.flush();
		this.compileChangedAlloySources();
	}

	/**
	 * Handles the files under "app" that changed after recordAlloySources().
	 */
	compileChangedAlloySources() {
		if (!this.alloySources) {
			return;
		}
		const previous = this.alloySources;
		const next = this.scanAlloySources();
		this.alloySources = null;
		for (const key of new Set([ ...previous.keys(), ...next.keys() ])) {
			if (previous.get(key) !== next.get(key)) {
				this.onAlloyChange(path.join(this.alloyDir, key));
			}
		}
	}

	/**
	 * @returns {Map<string, string>} path relative to "app" -> hash
	 */
	scanAlloySources() {
		const result = new Map();
		const walk = (dir, relative) => {
			let entries;
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				// Ignore the same files as watch().
				if (entry.name.startsWith('.') || entry.name.endsWith('~')) {
					continue;
				}
				const file = path.join(dir, entry.name);
				const key = relative ? `${relative}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					walk(file, key);
				} else if (entry.isFile()) {
					const info = this.hashFile(file);
					info && result.set(key, info.hash);
				}
			}
		};
		walk(this.alloyDir, '');
		return result;
	}

	/**
	 * Closes the port, the connections and the watchers.
	 */
	stop() {
		clearTimeout(this.flushTimer);
		for (const watcher of this.watchers) {
			watcher.close();
		}
		this.watchers = [];
		for (const client of this.clients) {
			client.socket.destroy();
		}
		this.clients.clear();
		this.server && this.server.close();
	}

	watch(dir, onChange, recursive = true) {
		if (!fs.existsSync(dir)) {
			return;
		}
		const watcher = fs.watch(dir, { recursive }, (_event, file) => {
			const name = file ? path.basename(file.toString()) : '';
			if (name.startsWith('.') || name.endsWith('~')) {
				return;
			}
			onChange(file ? path.join(dir, file.toString()) : null);
		});
		watcher.on('error', err => this.logger.error(`[HotReload] Watcher failed: ${err.message}`));
		this.watchers.push(watcher);
	}

	/**
	 * Lists the files as the app sees them at runtime.
	 * A file in a platform directory replaces the file of the same name in "Resources".
	 * @returns {Map<string, {file: string, hash: string, size: number}>}
	 */
	scan() {
		const result = new Map();
		const platformEntries = this.platformDirs.map(() => []);
		const walk = (dir, relative, platformIndex) => {
			let entries;
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.name.startsWith('.')) {
					continue;
				}
				const file = path.join(dir, entry.name);
				const rel = relative ? `${relative}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					if (platformIndex < 0 && !relative && PLATFORM_DIRS.includes(entry.name)) {
						const index = this.platformDirs.indexOf(entry.name);
						if (index >= 0) {
							walk(file, '', index);
						}
						continue;
					}
					walk(file, rel, platformIndex);
				} else if (entry.isFile()) {
					const info = this.hashFile(file);
					if (!info) {
						continue;
					}
					if (platformIndex >= 0) {
						platformEntries[platformIndex].push([ rel, info ]);
					} else {
						result.set(rel, info);
					}
				}
			}
		};
		walk(this.resourcesDir, '', -1);
		for (const entries of platformEntries) {
			for (const [ key, info ] of entries) {
				result.set(key, info);
			}
		}
		return result;
	}

	/**
	 * @param {Map<string, object>} resources the result of scan()
	 * @returns {Map<string, object>} the files that the app can load from the override directory
	 */
	reloadable(resources) {
		const result = new Map();
		for (const [ key, entry ] of resources) {
			if (isReloadable(key)) {
				result.set(key, entry);
			}
		}
		return result;
	}

	/**
	 * Lists the files that only a build can put into the app: the resources that are not JS or JSON
	 * or that have a name that the app refuses (see isSafePath()),
	 * the "tiapp.xml" file, and the files in the "i18n", "platform" and "modules" directories.
	 * @param {Map<string, object>} resources the result of scan()
	 * @returns {Map<string, string>} project path -> signature of the content
	 */
	scanRebuildFiles(resources) {
		const result = new Map();
		for (const [ key, entry ] of resources) {
			if (!isReloadable(key)) {
				result.set(`Resources/${key}`, entry.hash);
			}
		}
		const add = (file, relative, statOnly) => {
			if (!statOnly) {
				const info = this.hashFile(file);
				info && result.set(relative, info.hash);
				return;
			}
			try {
				// A module can hold large binary files, so do not read them.
				const stat = fs.statSync(file);
				result.set(relative, `${stat.mtimeMs}:${stat.size}`);
			} catch {
				// The file went away between the directory listing and the stat.
			}
		};
		const walk = (dir, relative, statOnly) => {
			let entries;
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				if (entry.name.startsWith('.')) {
					continue;
				}
				if (entry.isDirectory()) {
					walk(path.join(dir, entry.name), `${relative}/${entry.name}`, statOnly);
				} else if (entry.isFile()) {
					add(path.join(dir, entry.name), `${relative}/${entry.name}`, statOnly);
				}
			}
		};
		add(path.join(this.projectDir, 'tiapp.xml'), 'tiapp.xml', false);
		for (const dir of REBUILD_DIRS) {
			walk(path.join(this.projectDir, dir), dir, dir === 'modules');
		}
		return result;
	}

	/**
	 * Tells the user when a file changed that hot reload cannot update. The app does not restart for it.
	 * @param {Map<string, object>} resources the result of scan()
	 */
	reportRebuildFiles(resources) {
		const previous = this.rebuildFiles;
		const next = this.scanRebuildFiles(resources);
		const changed = [];
		for (const [ key, signature ] of next) {
			if (previous.get(key) !== signature) {
				changed.push(key);
			}
		}
		for (const key of previous.keys()) {
			if (!next.has(key)) {
				changed.push(key);
			}
		}
		this.rebuildFiles = next;
		changed.push(...this.changedAlloyRebuildFiles);
		this.changedAlloyRebuildFiles.clear();
		if (changed.length) {
			this.logger.warn(`[HotReload] Changed: ${changed.join(', ')}`);
			this.logger.warn('[HotReload] Hot reload cannot apply this change. Build the app again to see it.');
		}
	}

	hashFile(file) {
		try {
			const stat = fs.statSync(file);
			const cached = this.hashCache.get(file);
			if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
				return { file, hash: cached.hash, size: cached.size };
			}
			const hash = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
			this.hashCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, hash });
			return { file, hash, size: stat.size };
		} catch {
			// The file went away between the directory listing and the read.
			return null;
		}
	}

	computeManifest(state) {
		const hash = crypto.createHash('sha1');
		for (const key of [ ...state.keys() ].sort()) {
			hash.update(`${key}:${state.get(key).hash}\n`);
		}
		return hash.digest('hex');
	}

	/**
	 * Builds the require index for a state: the index of the build, plus the new files, minus the removed files.
	 * @param {Map<string, object>} state runtime path -> file info
	 * @returns {string|null} the JSON content, or null when the index of the build is correct
	 */
	computeIndex(state) {
		if (!this.baseIndex) {
			return null;
		}
		const index = Object.assign({}, this.baseIndex);
		let changed = false;
		for (const key of state.keys()) {
			if (!this.baseline.has(key) && INDEX_FILE_REGEXP.test(key) && !index[`Resources/${key}`]) {
				index[`Resources/${key}`] = 1;
				changed = true;
			}
		}
		for (const key of this.baseline.keys()) {
			if (!state.has(key) && index[`Resources/${key}`]) {
				delete index[`Resources/${key}`];
				changed = true;
			}
		}
		return changed ? JSON.stringify(index) : null;
	}

	scheduleFlush() {
		clearTimeout(this.flushTimer);
		this.flushTimer = setTimeout(() => this.flush(), DEBOUNCE_MS);
	}

	/**
	 * Compares the project with the last state and sends the difference to every app.
	 */
	flush() {
		if (this.alloyRunning) {
			// The Alloy compiler still writes files. compileAlloy() calls flush() when it is done.
			return;
		}
		const previous = this.current;
		const resources = this.scan();
		this.reportRebuildFiles(resources);
		const next = this.reloadable(resources);
		const changed = [];
		const removed = [];
		for (const [ key, entry ] of next) {
			const old = previous.get(key);
			if (!old || old.hash !== entry.hash) {
				changed.push(key);
			}
		}
		for (const key of previous.keys()) {
			if (!next.has(key)) {
				removed.push(key);
			}
		}
		this.current = next;
		this.manifest = this.computeManifest(next);
		if (!changed.length && !removed.length) {
			return;
		}

		this.logger.info(`[HotReload] Changed: ${[ ...changed, ...removed ].join(', ')}`);
		const index = this.computeIndex(next);
		const frame = this.buildPatch(changed, removed, false, 'restart', index !== this.sentIndex ? index : undefined);
		if (!frame) {
			// Keep the last state that the apps hold, so that the next change sends these files again.
			this.current = previous;
			this.manifest = this.computeManifest(previous);
			return;
		}
		this.sentIndex = index;
		for (const client of this.clients) {
			if (client.needsReset) {
				this.sendFullState(client, 'restart');
			} else if (client.ready) {
				client.socket.write(frame);
			}
		}
	}

	/**
	 * @param {string[]} changed runtime paths to send
	 * @param {string[]} removed runtime paths to delete
	 * @param {boolean} reset true when the app must delete its override directory first
	 * @param {string} action what the app does after it applied the patch
	 * @param {string|null} [index] new require index, null to delete the override, undefined for no change
	 * @returns {Buffer|null} the frame, or null when a file cannot be read or transformed
	 */
	buildPatch(changed, removed, reset, action, index) {
		const files = [];
		const bodies = [];
		for (const key of changed) {
			const entry = this.current.get(key);
			let content;
			try {
				content = fs.readFileSync(entry.file);
			} catch (err) {
				this.logger.error(`[HotReload] Cannot read ${entry.file}: ${err.message}`);
				return null;
			}
			if (this.transform) {
				try {
					content = Buffer.from(this.transform(key, entry.file, content));
				} catch (err) {
					// A syntax error in the source. The app keeps the last version that works.
					this.logger.error(`[HotReload] Cannot process ${entry.file}: ${err.codeFrame || err.message}`);
					return null;
				}
			}
			files.push({ path: key, hash: entry.hash, size: content.length });
			bodies.push(content);
		}
		return encodeFrame({
			t: 'patch',
			id: this.nextPatchId++,
			action,
			reset,
			manifest: this.manifest,
			files,
			removed,
			index
		}, Buffer.concat(bodies));
	}

	onConnection(socket) {
		const client = { socket, ready: false, needsReset: false, resetId: 0, parser: new FrameParser() };
		socket.setNoDelay(true);
		socket.on('data', chunk => {
			let frames;
			try {
				frames = client.parser.push(chunk);
			} catch (err) {
				this.logger.warn(`[HotReload] Closed a connection: ${err.message}`);
				socket.destroy();
				return;
			}
			for (const frame of frames) {
				this.onMessage(client, frame.header);
			}
		});
		socket.on('error', () => {});
		socket.on('close', () => {
			if (this.clients.delete(client)) {
				this.logger.info('[HotReload] App disconnected');
			}
		});
	}

	onMessage(client, message) {
		if (!client.ready) {
			if (message.t !== 'hello' || message.token !== this.token || message.v !== PROTOCOL_VERSION) {
				// Another app with a hot reload client runs on the device. It is from a different build.
				const name = typeof message.app === 'string' ? message.app : 'an app';
				this.logger.warn(`[HotReload] Refused ${name}: it is not from this build`);
				client.socket.end(encodeFrame({ t: 'reject', reason: 'The app is not from the build that this server belongs to' }));
				return;
			}
			client.ready = true;
			this.clients.add(client);
			this.logger.info('[HotReload] App connected');
			this.sync(client, message.manifest);
			return;
		}

		if (message.t === 'ack') {
			this.onAck(client, message);
		}
	}

	/**
	 * Handles the answer to a patch. After a failed patch, the files in the app are in an unknown state,
	 * so the app needs a patch that replaces all overrides.
	 * @param {object} client the connection
	 * @param {object} message the ack message
	 */
	onAck(client, message) {
		if (message.ok) {
			if (message.id === client.resetId) {
				client.needsReset = false;
			}
			return;
		}
		this.logger.error(`[HotReload] App failed to apply patch ${message.id}: ${message.error}`);
		if (message.id < client.resetId) {
			// A full patch is on its way already.
			return;
		}
		client.needsReset = true;
		if (message.id === client.resetId) {
			// The full patch failed too. Wait for the next change, because an instant retry can loop forever.
			return;
		}
		this.sendFullState(client, 'restart');
	}

	/**
	 * Brings an app that just connected to the current state.
	 * @param {object} client the connection
	 * @param {string} manifest the manifest that the app holds
	 */
	sync(client, manifest) {
		if (manifest === this.manifest) {
			client.socket.write(encodeFrame({
				t: 'patch', id: this.nextPatchId++, action: 'none', reset: false, manifest: this.manifest, files: [], removed: []
			}));
			return;
		}

		// An app without overrides that matches the build needs no restart.
		this.sendFullState(client, manifest ? 'restart' : 'none');
	}

	/**
	 * Sends every difference from the build, and replaces all overrides of the app.
	 * @param {object} client the connection
	 * @param {string} emptyAction what the app does when no file differs from the build
	 */
	sendFullState(client, emptyAction) {
		const changed = [];
		const removed = [];
		for (const [ key, entry ] of this.current) {
			if (this.baseline.get(key) !== entry.hash) {
				changed.push(key);
			}
		}
		for (const key of this.baseline.keys()) {
			if (!this.current.has(key)) {
				removed.push(key);
			}
		}
		const action = changed.length || removed.length ? 'restart' : emptyAction;
		// The reset deletes the index override of the app, so send the index only when one is necessary.
		const frame = this.buildPatch(changed, removed, true, action, this.computeIndex(this.current) || undefined);
		if (frame) {
			client.resetId = this.nextPatchId - 1;
			client.socket.write(frame);
		}
	}

	/**
	 * Handles a change under "app". A source file starts the Alloy compiler. Another file, for example
	 * an image, needs a build, so the compiler does not run and the user gets the warning.
	 * @param {string|null} file the changed file under "app"
	 */
	onAlloyChange(file) {
		if (file) {
			try {
				if (fs.statSync(file).isDirectory()) {
					return;
				}
			} catch {
				// The file is removed. Its name still tells what to do.
			}
			const relative = path.relative(this.projectDir, file).replace(/\\/g, '/');
			if (ALLOY_REBUILD_DIR_REGEXP.test(relative) || !ALLOY_SOURCE_REGEXP.test(relative)) {
				this.changedAlloyRebuildFiles.add(relative);
				this.scheduleFlush();
				return;
			}
		}
		this.compileAlloy(file);
	}

	/**
	 * Before each compile, Alloy deletes the platform directory in "Resources" when "app" has no directory
	 * for the platform. A compile of one file does not write "app.js" and the Alloy library files again,
	 * so the app would lose them. Such a project needs a full compile.
	 * @returns {boolean}
	 */
	canCompileSingleFile() {
		const platformDir = this.platform === 'ios' ? 'iphone' : this.platform;
		return [ 'assets', 'lib', 'vendor' ].some(dir => fs.existsSync(path.join(this.alloyDir, dir, platformDir)));
	}

	/**
	 * Runs the Alloy compiler. The compiler writes to "Resources", and flush() sends the result.
	 * @param {string|null} file the changed file under "app"
	 */
	compileAlloy(file) {
		if (this.alloyRunning) {
			this.alloyQueued = { file };
			return;
		}
		this.alloyRunning = true;

		let config = Object.entries({ ...this.alloyConfig, platform: this.platform })
			.filter(([ , value ]) => value !== undefined && value !== null && value !== '')
			.map(([ key, value ]) => `${key}=${value}`)
			.join(',');
		if (file) {
			const relative = path.relative(this.projectDir, file).replace(/\\/g, '/');
			if (this.canCompileSingleFile() && !relative.startsWith('app/themes/') && !ALLOY_FULL_COMPILE_FILES.includes(relative)) {
				config += `,file=${relative}`;
			}
		}

		const { command, args, options } = alloyCommand([ 'compile', this.alloyDir, '--no-colors', '--config', config ]);
		const started = Date.now();
		let output = '';
		const done = (code, err) => {
			if (!this.alloyRunning) {
				return;
			}
			this.alloyRunning = false;
			if (err || code) {
				this.logger.error(`[HotReload] Alloy compile failed: ${err ? err.message : output.trim()}`);
			} else {
				this.logger.info(`[HotReload] Alloy compile finished in ${Date.now() - started} ms`);
			}
			if (this.alloyQueued) {
				const queued = this.alloyQueued;
				this.alloyQueued = null;
				// More than one file changed during the compile, so compile the whole project.
				this.compileAlloy(queued.file === file ? file : null);
				return;
			}
			if (!err && !code) {
				this.flush();
			}
		};
		let child;
		try {
			child = spawn(command, args, { ...options, cwd: this.projectDir });
		} catch (err) {
			// spawn() throws for some errors. Do not stop the server for them.
			done(1, err);
			return;
		}
		child.stdout.on('data', data => output += data);
		child.stderr.on('data', data => output += data);
		child.on('error', err => done(1, err));
		child.on('close', code => done(code));
	}
}
