/*
 * Titanium SDK
 * Copyright TiDev, Inc. 04/07/2022-Present
 * Licensed under the terms of the Apache Public License
 * Please see the LICENSE included with this distribution for details.
 */

import { expect } from 'chai';
import fs from 'fs-extra';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { HotReloadServer, FrameParser, alloyCommand, encodeFrame, isSafePath, parsePort, DEFAULT_PORT } from '../lib/hot-reload/server.js';

const PORT = 8399;
const TOKEN = 'secret';
const noopLogger = { info() {}, warn() {}, error() {} };

/**
 * Waits until the condition is true.
 * @param {Function} condition returns true when the wait is over
 * @returns {Promise<void>}
 */
async function waitFor(condition) {
	const end = Date.now() + 3000;
	while (!condition()) {
		if (Date.now() > end) {
			throw new Error('Timeout');
		}
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}

/**
 * Connects a fake app and collects the patches that it receives.
 * @param {string} token token for the hello message
 * @param {string} manifest manifest for the hello message
 * @returns {Promise<object>}
 */
function connect(token, manifest) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(PORT, '127.0.0.1');
		const parser = new FrameParser();
		const client = { socket, patches: [], messages: [], closed: false };
		socket.on('error', reject);
		socket.on('close', () => client.closed = true);
		socket.on('connect', () => {
			socket.write(encodeFrame({ t: 'hello', v: 1, token, platform: 'android', manifest }));
			resolve(client);
		});
		socket.on('data', chunk => {
			for (const frame of parser.push(chunk)) {
				if (frame.header.t !== 'patch') {
					client.messages.push(frame.header);
					continue;
				}
				let offset = 0;
				const contents = {};
				for (const file of frame.header.files) {
					contents[file.path] = frame.body.toString('utf8', offset, offset + file.size);
					offset += file.size;
				}
				client.patches.push({ ...frame.header, contents });
			}
		});
	});
}

describe('hot reload server', function () {
	let projectDir;
	let server;
	const clients = [];

	async function open(token, manifest) {
		const client = await connect(token, manifest);
		clients.push(client);
		return client;
	}

	beforeEach(async function () {
		projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ti-hot-reload-'));
		await fs.outputFile(path.join(projectDir, 'Resources', 'app.js'), 'one');
		await fs.outputFile(path.join(projectDir, 'Resources', 'ui', 'win.js'), 'generic');
		await fs.outputFile(path.join(projectDir, 'Resources', 'android', 'ui', 'win.js'), 'android');
		await fs.outputFile(path.join(projectDir, 'Resources', 'iphone', 'ios.js'), 'ios');
		server = new HotReloadServer({
			projectDir,
			platform: 'android',
			token: TOKEN,
			port: PORT,
			logger: noopLogger,
			baseIndex: { 'Resources/app.js': 1, 'Resources/ui/win.js': 1, 'Resources/ti.main.js': 1 }
		});
		await server.start();
	});

	afterEach(async function () {
		clients.splice(0).forEach(client => client.socket.destroy());
		server.stop();
		await fs.remove(projectDir);
	});

	it('splits a byte stream into frames', function () {
		const parser = new FrameParser();
		const bytes = Buffer.concat([
			encodeFrame({ t: 'a' }, Buffer.from('body')),
			encodeFrame({ t: 'b' })
		]);
		expect(parser.push(bytes.subarray(0, 7))).to.have.length(0);
		const frames = parser.push(bytes.subarray(7));
		expect(frames.map(frame => frame.header.t)).to.deep.equal([ 'a', 'b' ]);
		expect(frames[0].body.toString()).to.equal('body');
	});

	it('reads the port option', function () {
		expect(parsePort(undefined)).to.equal(DEFAULT_PORT);
		expect(parsePort('9000')).to.equal(9000);
		expect(parsePort(9000)).to.equal(9000);
		expect(parsePort('abc')).to.equal(null);
		expect(parsePort('0')).to.equal(null);
		expect(parsePort('70000')).to.equal(null);
		expect(parsePort(true)).to.equal(null);
	});

	it('accepts only paths that stay inside the override directory', function () {
		expect(isSafePath('app.js')).to.equal(true);
		expect(isSafePath('ui/my win.js')).to.equal(true);
		expect(isSafePath('lib/.hidden/a.js')).to.equal(true);
		expect(isSafePath('')).to.equal(false);
		expect(isSafePath(null)).to.equal(false);
		expect(isSafePath('/app.js')).to.equal(false);
		expect(isSafePath('ui//win.js')).to.equal(false);
		expect(isSafePath('../app.js')).to.equal(false);
		expect(isSafePath('ui/./win.js')).to.equal(false);
		// Android decodes "%2e%2e" to ".." when it opens the file.
		expect(isSafePath('%2e%2e/%2e%2e/shared_prefs/x.js')).to.equal(false);
		expect(isSafePath('..\\app.js')).to.equal(false);
		expect(isSafePath('file:app.js')).to.equal(false);
		expect(isSafePath('a?b.js')).to.equal(false);
		expect(isSafePath('a#b.js')).to.equal(false);
		expect(isSafePath('a\nb.js')).to.equal(false);
	});

	it('uses the same path check in the app client', async function () {
		const source = file => fs.readFile(new URL(`../lib/hot-reload/${file}`, import.meta.url), 'utf8');
		const check = text => text.match(/^const UNSAFE_PATH_CHARS_REGEXP = .*$/m)[0];
		expect(check(await source('client.js'))).to.equal(check(await source('server.js')));
	});

	it('treats a JS file with an unsafe name as a file that needs a build', async function () {
		const warnings = [];
		server.logger = { ...noopLogger, warn: message => warnings.push(message) };
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);

		await fs.outputFile(path.join(projectDir, 'Resources', '100%.js'), 'percent');
		await waitFor(() => warnings.some(message => message.includes('Resources/100%.js')));
		expect(server.current.has('100%.js')).to.equal(false);
		expect(client.patches).to.have.length(1);
	});

	it('maps the platform directory to runtime paths', function () {
		const state = server.scan();
		expect([ ...state.keys() ].sort()).to.deep.equal([ 'app.js', 'ui/win.js' ]);
		expect(state.get('ui/win.js').file).to.equal(path.join(projectDir, 'Resources', 'android', 'ui', 'win.js'));
	});

	it('merges the iOS platform directories, "ios" wins over "iphone"', async function () {
		await fs.outputFile(path.join(projectDir, 'Resources', 'iphone', 'ui', 'win.js'), 'iphone');
		await fs.outputFile(path.join(projectDir, 'Resources', 'ios', 'ui', 'win.js'), 'ios');
		await fs.outputFile(path.join(projectDir, 'Resources', 'iphone', 'ios', 'nested.js'), 'nested');
		const iosServer = new HotReloadServer({
			projectDir, platform: 'ios', platformDirs: [ 'iphone', 'ios' ], token: TOKEN, port: PORT + 1, logger: noopLogger
		});
		const state = iosServer.scan();
		expect([ ...state.keys() ].sort()).to.deep.equal([ 'app.js', 'ios.js', 'ios/nested.js', 'ui/win.js' ]);
		expect(state.get('ui/win.js').file).to.equal(path.join(projectDir, 'Resources', 'ios', 'ui', 'win.js'));
	});

	it('closes a connection with a wrong token', async function () {
		const client = await open('wrong', '');
		await waitFor(() => client.closed);
		expect(client.patches).to.have.length(0);
		expect(client.messages.map(message => message.t)).to.deep.equal([ 'reject' ]);
	});

	it('sends no files to an app that matches the build', async function () {
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);
		expect(client.patches[0]).to.include({ action: 'none', reset: true });
		expect(client.patches[0].files).to.have.length(0);
	});

	it('sends a changed file and a restart', async function () {
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);
		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'two');
		await waitFor(() => client.patches.length === 2);
		const patch = client.patches[1];
		expect(patch).to.include({ action: 'restart', reset: false });
		expect(patch.contents).to.deep.equal({ 'app.js': 'two' });
		expect(patch.manifest).to.equal(server.manifest);
	});

	it('brings an app with an unknown state back to the current state', async function () {
		const first = await open(TOKEN, '');
		await waitFor(() => first.patches.length === 1);
		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'two');
		await waitFor(() => first.patches.length === 2);

		const same = await open(TOKEN, first.patches[1].manifest);
		await waitFor(() => same.patches.length === 1);
		expect(same.patches[0]).to.include({ action: 'none', reset: false });

		const stale = await open(TOKEN, 'unknown');
		await waitFor(() => stale.patches.length === 1);
		expect(stale.patches[0]).to.include({ action: 'restart', reset: true });
		expect(stale.patches[0].contents).to.deep.equal({ 'app.js': 'two' });
	});

	it('sends the transformed content of a changed file', async function () {
		let failed = false;
		server.transform = (runtimePath, file, content) => {
			if (content.toString() === 'broken') {
				failed = true;
				throw new Error('syntax error');
			}
			return Buffer.from(`${runtimePath}:${path.basename(file)}:${content}`);
		};
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);

		// The server sends no patch for a file with an error, and sends the file after the fix.
		const before = server.manifest;
		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'broken');
		await waitFor(() => failed);
		expect(client.patches).to.have.length(1);
		expect(server.manifest).to.equal(before);

		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'two');
		await waitFor(() => client.patches.length === 2);
		expect(client.patches[1].contents).to.deep.equal({ 'app.js': 'app.js:app.js:two' });
	});

	it('updates the require index for a new file and a removed file', async function () {
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);
		expect(client.patches[0]).to.not.have.property('index');

		// A changed file needs no new index.
		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'two');
		await waitFor(() => client.patches.length === 2);
		expect(client.patches[1]).to.not.have.property('index');

		await fs.outputFile(path.join(projectDir, 'Resources', 'lib', 'new.js'), 'new');
		await fs.outputFile(path.join(projectDir, 'Resources', 'lib', 'logo.png'), 'png');
		await waitFor(() => client.patches.length === 3);
		expect(JSON.parse(client.patches[2].index)).to.deep.equal({
			'Resources/app.js': 1, 'Resources/ui/win.js': 1, 'Resources/ti.main.js': 1, 'Resources/lib/new.js': 1
		});

		await fs.remove(path.join(projectDir, 'Resources', 'app.js'));
		await waitFor(() => client.patches.length === 4);
		expect(JSON.parse(client.patches[3].index)).to.deep.equal({
			'Resources/ui/win.js': 1, 'Resources/ti.main.js': 1, 'Resources/lib/new.js': 1
		});

		// An app that connects later gets the same index with the reset.
		const late = await open(TOKEN, 'unknown');
		await waitFor(() => late.patches.length === 1);
		expect(late.patches[0].index).to.equal(client.patches[3].index);

		// The index of the build is correct again, so the app deletes its override.
		await fs.remove(path.join(projectDir, 'Resources', 'lib'));
		await fs.outputFile(path.join(projectDir, 'Resources', 'app.js'), 'one');
		await waitFor(() => client.patches.length >= 5 && client.patches[client.patches.length - 1].index === null);
	});

	it('warns and sends no patch for a file that needs a build', async function () {
		const warnings = [];
		server.logger = { ...noopLogger, warn: message => warnings.push(message) };
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);

		await fs.outputFile(path.join(projectDir, 'Resources', 'logo.png'), 'image');
		await waitFor(() => warnings.some(message => message.includes('Resources/logo.png')));
		await fs.outputFile(path.join(projectDir, 'tiapp.xml'), '<ti:app/>');
		await waitFor(() => warnings.some(message => message.includes('tiapp.xml')));
		expect(warnings.some(message => message.includes('Build the app again'))).to.equal(true);

		// The next patch holds the JS file only, and the manifest does not count the other files.
		await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'two');
		await waitFor(() => client.patches.length === 2);
		expect(client.patches[1].contents).to.deep.equal({ 'app.js': 'two' });
		expect(client.patches[1].removed).to.deep.equal([]);
	});

	it('does not run the Alloy compiler for an image under "app"', async function () {
		const warnings = [];
		const compiled = [];
		server.logger = { ...noopLogger, warn: message => warnings.push(message) };
		server.compileAlloy = file => compiled.push(file);

		const image = path.join(projectDir, 'app', 'assets', 'images', 'logo.png');
		const strings = path.join(projectDir, 'app', 'i18n', 'en', 'strings.xml');
		const controller = path.join(projectDir, 'app', 'controllers', 'index.js');
		await fs.outputFile(image, 'image');
		await fs.outputFile(strings, '<resources/>');
		await fs.outputFile(controller, 'code');
		server.onAlloyChange(image);
		server.onAlloyChange(strings);
		server.onAlloyChange(controller);

		expect(compiled).to.deep.equal([ controller ]);
		await waitFor(() => warnings.length === 2);
		expect(warnings[0]).to.include('app/assets/images/logo.png').and.to.include('app/i18n/en/strings.xml');
		expect(warnings[1]).to.include('Build the app again');
	});

	it('reports a removed file', async function () {
		const client = await open(TOKEN, '');
		await waitFor(() => client.patches.length === 1);
		await fs.remove(path.join(projectDir, 'Resources', 'app.js'));
		await waitFor(() => client.patches.length === 2);
		expect(client.patches[1].removed).to.deep.equal([ 'app.js' ]);
	});

	describe('changes during the build', function () {
		let buildServer;

		beforeEach(function () {
			server.stop();
		});

		afterEach(function () {
			buildServer.stop();
		});

		function create() {
			buildServer = new HotReloadServer({ projectDir, platform: 'android', token: TOKEN, port: PORT, logger: noopLogger });
			return buildServer;
		}

		it('sends a file that changed after the build copied the resources', async function () {
			create().recordBaseline();
			await fs.writeFile(path.join(projectDir, 'Resources', 'app.js'), 'edited');
			await buildServer.start();

			const client = await open(TOKEN, '');
			await waitFor(() => client.patches.length === 1);
			expect(client.patches[0]).to.include({ action: 'restart', reset: true });
			expect(client.patches[0].contents).to.deep.equal({ 'app.js': 'edited' });
		});

		it('compiles the Alloy sources that changed after the build compiled them', async function () {
			const file = name => path.join(projectDir, 'app', 'controllers', name);
			await fs.outputFile(file('index.js'), 'one');
			await fs.outputFile(file('same.js'), 'one');
			await fs.outputFile(file('old.js'), 'one');
			const compiled = [];
			create().compileAlloy = name => compiled.push(name);
			buildServer.recordAlloySources();
			await fs.writeFile(file('index.js'), 'edited');
			await fs.remove(file('old.js'));
			buildServer.compileChangedAlloySources();
			expect(compiled.sort()).to.deep.equal([ file('index.js'), file('old.js') ]);
		});
	});

	describe('failed patches', function () {
		const ack = (client, patch, ok) =>
			client.socket.write(encodeFrame({ t: 'ack', id: patch.id, ok, error: ok ? undefined : 'disk full' }));
		const write = (name, content) => fs.writeFile(path.join(projectDir, 'Resources', name), content);

		it('replaces all overrides after a failed patch', async function () {
			const client = await open(TOKEN, '');
			await waitFor(() => client.patches.length === 1);
			await write('app.js', 'two');
			await waitFor(() => client.patches.length === 2);

			ack(client, client.patches[1], false);
			await waitFor(() => client.patches.length === 3);
			expect(client.patches[2]).to.include({ action: 'restart', reset: true });
			expect(client.patches[2].contents).to.deep.equal({ 'app.js': 'two' });

			// After the full patch succeeds, the app gets single changes again.
			ack(client, client.patches[2], true);
			await waitFor(() => ![ ...server.clients ][0].needsReset);
			await write('app.js', 'three');
			await waitFor(() => client.patches.length === 4);
			expect(client.patches[3].reset).to.equal(false);
		});

		it('waits for the next change when the full patch fails too', async function () {
			const client = await open(TOKEN, '');
			await waitFor(() => client.patches.length === 1);
			await write('app.js', 'two');
			await waitFor(() => client.patches.length === 2);
			ack(client, client.patches[1], false);
			await waitFor(() => client.patches.length === 3);

			ack(client, client.patches[2], false);
			await new Promise(resolve => setTimeout(resolve, 200));
			expect(client.patches).to.have.length(3);

			await fs.writeFile(path.join(projectDir, 'Resources', 'android', 'ui', 'win.js'), 'changed');
			await waitFor(() => client.patches.length === 4);
			expect(client.patches[3].reset).to.equal(true);
			expect(client.patches[3].contents).to.deep.equal({ 'app.js': 'two', 'ui/win.js': 'changed' });
		});
	});

	describe('Alloy compiler', function () {
		it('starts "alloy.cmd" through the shell on Windows', function () {
			const result = alloyCommand([ 'compile', 'C:\\my app\\app' ], 'win32', '');
			expect(result.command).to.equal('cmd');
			expect(result.args).to.deep.equal([ '/d', '/s', '/c', '"alloy.cmd "compile" "C:\\my app\\app""' ]);
			expect(result.options).to.deep.equal({ windowsVerbatimArguments: true });
		});

		it('starts Alloy directly on other platforms and with ALLOY_PATH', function () {
			expect(alloyCommand([ 'compile' ], 'linux', '')).to.deep.equal({ command: 'alloy', args: [ 'compile' ], options: {} });
			expect(alloyCommand([ 'compile' ], 'win32', 'C:\\alloy')).to.deep.equal({
				command: process.execPath, args: [ 'C:\\alloy', 'compile' ], options: {}
			});
		});

		it('passes the options of the build to the compiler', async function () {
			const script = path.join(projectDir, 'alloy-stub.cjs');
			const output = path.join(projectDir, 'args.json');
			await fs.writeFile(script, `require('fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`);
			const alloyPath = process.env.ALLOY_PATH;
			process.env.ALLOY_PATH = script;
			try {
				server.alloyConfig = { deploytype: 'test', target: 'device', theme: undefined };
				await fs.ensureDir(path.join(projectDir, 'app', 'assets', 'android'));
				server.compileAlloy(path.join(projectDir, 'app', 'controllers', 'index.js'));
				await waitFor(() => !server.alloyRunning);
			} finally {
				if (alloyPath === undefined) {
					delete process.env.ALLOY_PATH;
				} else {
					process.env.ALLOY_PATH = alloyPath;
				}
			}
			const args = await fs.readJson(output);
			expect(args[args.indexOf('--config') + 1])
				.to.equal('deploytype=test,target=device,platform=android,file=app/controllers/index.js');
		});

		it('compiles one file only if "app" has a directory for the platform', async function () {
			expect(server.canCompileSingleFile()).to.equal(false);
			await fs.ensureDir(path.join(projectDir, 'app', 'lib', 'iphone'));
			expect(server.canCompileSingleFile()).to.equal(false);
			server.platform = 'ios';
			expect(server.canCompileSingleFile()).to.equal(true);
		});

		it('keeps running when the compiler cannot start', function () {
			const errors = [];
			server.logger = { ...noopLogger, error: message => errors.push(message) };
			server.projectDir = `${projectDir}\0`; // spawn() throws for a null byte
			server.compileAlloy(null);
			expect(server.alloyRunning).to.equal(false);
			expect(errors[0]).to.include('Alloy compile failed');
		});
	});
});
