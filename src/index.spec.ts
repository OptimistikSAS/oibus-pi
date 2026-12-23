import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PiBridge,
  PiConnection,
  __resetSharedBridgeForTesting,
  extractFromPkgSnapshotIfNeeded,
  resolvePiBinaryPath,
  toHelperRequest,
  toReadResult
} from './index';

/** A fake child process good enough to drive the streams + event listeners the same way a real one would. */
class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = Object.assign(new EventEmitter(), { write: mock.fn((_chunk: string) => true), end: mock.fn() });
  kill = mock.fn(() => true);

  respond(response: unknown): void {
    this.stdout.write(`${JSON.stringify(response)}\n`);
  }

  request(index: number): Record<string, unknown> {
    return JSON.parse((this.stdin.write.mock.calls[index].arguments[0] as string).trim());
  }

  lastRequest(): Record<string, unknown> {
    return this.request(this.stdin.write.mock.calls.length - 1);
  }
}

const originalPlatform = process.platform;
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

const setPkg = (enabled: boolean) => {
  if (enabled) {
    (process as unknown as { pkg?: unknown }).pkg = {};
  } else {
    delete (process as unknown as { pkg?: unknown }).pkg;
  }
};

describe('resolvePiBinaryPath', () => {
  afterEach(() => {
    delete process.env.OIBUS_PI_WINDOWS_BINARY;
    delete process.env.OIBUS_PI_EXTRACT_DIR;
    setPkg(false);
    mock.restoreAll();
  });

  it('extracts the helper into OIBUS_PI_EXTRACT_DIR when running under pkg', () => {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-extract-dir-test-'));
    const originalArch = process.arch;
    const readFileSync = fs.readFileSync;
    const bundledPath = path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusPiWindows.exe');
    mock.method(fs, 'readFileSync', ((file: fs.PathOrFileDescriptor, options?: unknown) =>
      file === bundledPath ? Buffer.from('bundled helper') : readFileSync(file, options as BufferEncoding)) as typeof fs.readFileSync);
    Object.defineProperty(process, 'arch', { value: 'x64' });
    process.env.OIBUS_PI_EXTRACT_DIR = extractDir;
    setPkg(true);
    try {
      const resolved = resolvePiBinaryPath();
      assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(extractDir, 'oibus-pi'));
      assert.strictEqual(readFileSync(resolved, 'utf8'), 'bundled helper');
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
  });

  it('returns the OIBUS_PI_WINDOWS_BINARY override when set', () => {
    process.env.OIBUS_PI_WINDOWS_BINARY = 'C:\\custom\\OIBusPiWindows.exe';
    assert.strictEqual(resolvePiBinaryPath(), 'C:\\custom\\OIBusPiWindows.exe');
  });

  it('resolves the bundled x64 helper', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'x64' });
    try {
      assert.strictEqual(resolvePiBinaryPath(), path.join(__dirname, '..', 'runtimes', 'win-x64', 'OIBusPiWindows.exe'));
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });

  it('throws for an unsupported architecture', () => {
    const originalArch = process.arch;
    Object.defineProperty(process, 'arch', { value: 'arm64' });
    try {
      assert.throws(() => resolvePiBinaryPath(), /Unsupported architecture/);
    } finally {
      Object.defineProperty(process, 'arch', { value: originalArch });
    }
  });
});

// Exercised against throwaway scratch folders (not the package's own `runtimes/` folder or the real temp folder).
describe('extractFromPkgSnapshotIfNeeded', () => {
  let scratchDir: string;
  let tmpDir: string;
  let bundledPath: string;

  beforeEach(() => {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-pkg-test-'));
    tmpDir = path.join(scratchDir, 'tmp');
    bundledPath = path.join(scratchDir, 'OIBusPiWindows.exe');
    fs.writeFileSync(bundledPath, 'fake binary contents');
  });

  afterEach(() => {
    setPkg(false);
    mock.restoreAll();
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  it('returns the bundled path unchanged outside of a pkg bundle', () => {
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), bundledPath);
    assert.strictEqual(fs.existsSync(tmpDir), false);
  });

  it('copies the binary to a folder named after its content when running under pkg', () => {
    setPkg(true);
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(path.dirname(path.dirname(resolved)), path.join(tmpDir, 'oibus-pi'));
    assert.match(path.basename(path.dirname(resolved)), /^[0-9a-f]{16}$/);
    assert.strictEqual(path.basename(resolved), 'OIBusPiWindows.exe');
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusPiWindows.exe'], 'no temporary file left');
  });

  it('reuses an already extracted copy, which may be running', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const renameSync = mock.method(fs, 'renameSync');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(renameSync.mock.calls.length, 0);
  });

  it('extracts another version of the binary to another folder', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(bundledPath, 'new fake binary contents');
    const second = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.notStrictEqual(second, first);
    assert.strictEqual(fs.readFileSync(second, 'utf8'), 'new fake binary contents');
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('uses the copy of another process that won the extraction race', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'fake binary contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    const resolved = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.strictEqual(fs.readFileSync(resolved, 'utf8'), 'fake binary contents');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(resolved)), ['OIBusPiWindows.exe'], 'temporary file removed');
  });

  it('replaces an extracted copy that was altered, even with the same size', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), first);
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'fake binary contents');
  });

  it('refuses an altered copy that cannot be replaced (run by another process)', () => {
    setPkg(true);
    const first = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    fs.writeFileSync(first, 'FAKE BINARY CONTENTS');
    mock.method(fs, 'renameSync', () => {
      throw new Error('EBUSY: resource busy or locked, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(first)), ['OIBusPiWindows.exe'], 'temporary file removed');
  });

  it('refuses the copy of another process that does not match the bundled binary', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', (_from: fs.PathLike, to: fs.PathLike) => {
      fs.writeFileSync(to, 'tampered contents');
      throw new Error('EPERM: operation not permitted, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /SHA-256 mismatch/);
  });

  it('throws when the copy cannot be renamed into place', () => {
    setPkg(true);
    mock.method(fs, 'renameSync', () => {
      throw new Error('EACCES: permission denied, rename');
    });
    assert.throws(() => extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), /EACCES/);
  });

  it('removes the other files next to the helper, but not the copy another process is writing', () => {
    setPkg(true);
    const extracted = extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    const folder = path.dirname(extracted);
    const addFiles = () => {
      fs.writeFileSync(path.join(folder, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.config`, 'other');
      fs.mkdirSync(`${extracted}.local`);
      fs.writeFileSync(path.join(`${extracted}.local`, 'version.dll'), 'other');
      fs.writeFileSync(`${extracted}.123.tmp`, 'being written');
    };
    addFiles();
    assert.strictEqual(extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir), extracted);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusPiWindows.exe', 'OIBusPiWindows.exe.123.tmp']);

    addFiles();
    fs.rmSync(extracted);
    extractFromPkgSnapshotIfNeeded(bundledPath, tmpDir);
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['OIBusPiWindows.exe', 'OIBusPiWindows.exe.123.tmp']);
  });

  it('extracts to a folder of the Windows account by default, not to the temporary one', () => {
    const originalLocalAppData = process.env.LOCALAPPDATA;
    setPkg(true);
    try {
      process.env.LOCALAPPDATA = path.join(scratchDir, 'local');
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'local', 'oibus-pi')));
      delete process.env.LOCALAPPDATA;
      mock.method(os, 'homedir', () => path.join(scratchDir, 'home'));
      assert.ok(extractFromPkgSnapshotIfNeeded(bundledPath).startsWith(path.join(scratchDir, 'home', 'AppData', 'Local', 'oibus-pi')));
    } finally {
      if (originalLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });
});

describe('toReadResult', () => {
  it('builds the values of the named points and of the queries', () => {
    assert.deepStrictEqual(
      toReadResult({
        points: [
          { name: 'cdt158', point: 'CDT158', values: [['2026-01-01T00:00:00.000Z', 12, true]] },
          { name: 'cdt158', point: 'CDT158', filter: "'CDT158' > 20", values: [] }
        ],
        notFound: ['MISSING'],
        pointsErrors: [{ names: ['BROKEN'], filter: "'BROKEN' > 1", error: '[-11091] Event Not Found' }],
        queries: [
          {
            query: 'tag:=SIN*',
            filter: "'SINUSOID' > 1",
            points: [
              {
                point: 'SINUSOID',
                values: [
                  ['2026-01-01T00:00:00.000Z', 1.5, true],
                  ['2026-01-01T00:01:00.000Z', 'I/O Timeout', false]
                ]
              }
            ]
          },
          { query: 'pointsource:=X', points: [], error: '[-12010] Bad query' }
        ]
      }),
      {
        points: [
          { name: 'cdt158', point: 'CDT158', values: [{ timestamp: '2026-01-01T00:00:00.000Z', value: 12, good: true }] },
          { name: 'cdt158', point: 'CDT158', filter: "'CDT158' > 20", values: [] }
        ],
        notFound: ['MISSING'],
        pointsErrors: [{ names: ['BROKEN'], filter: "'BROKEN' > 1", error: '[-11091] Event Not Found' }],
        queries: [
          {
            query: 'tag:=SIN*',
            filter: "'SINUSOID' > 1",
            points: [
              {
                point: 'SINUSOID',
                values: [
                  { timestamp: '2026-01-01T00:00:00.000Z', value: 1.5, good: true },
                  { timestamp: '2026-01-01T00:01:00.000Z', value: 'I/O Timeout', good: false }
                ]
              }
            ]
          },
          { query: 'pointsource:=X', points: [], error: '[-12010] Bad query' }
        ]
      }
    );
  });

  it('defaults what is missing', () => {
    assert.deepStrictEqual(toReadResult({}), { points: [], notFound: [], pointsErrors: [], queries: [] });
  });

  it('names a point by its own name when the request name is missing', () => {
    assert.deepStrictEqual(toReadResult({ points: [{ point: 'CDT158', values: [] }] }).points, [{ name: 'CDT158', point: 'CDT158', values: [] }]);
  });
});

describe('toHelperRequest', () => {
  it('sends the points and queries as objects, with their filter when set', () => {
    assert.deepStrictEqual(
      toHelperRequest({
        points: ['CDT158', { name: 'SINUSOID' }, { name: 'SINUSOID', filter: " 'SINUSOID' > 50 " }, { name: 'TEXT', filter: '  ' }],
        queries: ['tag:=BA*', { query: 'tag:=SIN*', filter: "'SINUSOID' < 10" }, { query: 'tag:=X*', filter: '' }]
      }),
      {
        points: [{ name: 'CDT158' }, { name: 'SINUSOID' }, { name: 'SINUSOID', filter: "'SINUSOID' > 50" }, { name: 'TEXT' }],
        queries: [{ query: 'tag:=BA*' }, { query: 'tag:=SIN*', filter: "'SINUSOID' < 10" }, { query: 'tag:=X*' }]
      }
    );
  });

  it('sends empty lists by default', () => {
    assert.deepStrictEqual(toHelperRequest({}), { points: [], queries: [] });
  });
});

describe('PiBridge', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof createSpawnMock>;
  const createSpawnMock = () =>
    mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild as unknown as ReturnType<typeof import('node:child_process').spawn>;
    });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const createBridge = () => new PiBridge('binary.exe', spawnMock as any);

  beforeEach(() => {
    spawnMock = createSpawnMock();
  });

  it('spawns the helper lazily, once, with a hidden window', async () => {
    const bridge = createBridge();
    assert.strictEqual(bridge.isRunning, false);
    const first = bridge.send({ command: 'read', id: 'a' });
    const second = bridge.send({ command: 'read', id: 'b' });
    assert.strictEqual(bridge.isRunning, true);
    assert.strictEqual(spawnMock.mock.calls.length, 1);
    assert.strictEqual(spawnMock.mock.calls[0].arguments[0], 'binary.exe');
    assert.deepStrictEqual(spawnMock.mock.calls[0].arguments[2], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    bridge.stop();
    await assert.rejects(first);
    await assert.rejects(second);
  });

  it('tags every outgoing command with a distinct requestId and resolves by matching it back', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'read', id: 'a' });
    const second = bridge.send({ command: 'read', id: 'b' });

    const req1 = lastChild.request(0);
    const req2 = lastChild.request(1);
    assert.notStrictEqual(req1.requestId, req2.requestId);

    // Answer out of order — the second request's response arrives first.
    lastChild.respond({ requestId: req2.requestId, points: [] });
    lastChild.respond({ requestId: req1.requestId, points: [] });

    assert.deepStrictEqual(await second, { requestId: req2.requestId, points: [] });
    assert.deepStrictEqual(await first, { requestId: req1.requestId, points: [] });
  });

  it('ignores lines that are not JSON, have no requestId or answer no pending request', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    const { requestId } = lastChild.lastRequest();
    lastChild.stdout.write('not json\n');
    lastChild.respond({ error: 'no request id' });
    lastChild.respond({ requestId: 'unknown', ok: true });
    lastChild.respond({ requestId, ok: true });
    assert.deepStrictEqual(await pending, { requestId, ok: true });
  });

  it('fails every pending request when the process exits unexpectedly, with what it wrote to stderr', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    lastChild.stderr.write('Unhandled exception. System.OutOfMemoryException\n');
    await new Promise(resolve => setImmediate(resolve));
    lastChild.emit('exit', 1, null);
    await assert.rejects(pending, {
      message: 'PI helper exited unexpectedly (code 1, signal null): Unhandled exception. System.OutOfMemoryException'
    });
    assert.strictEqual(bridge.isRunning, false);
  });

  it('spawns a new process for the next command after an unexpected exit', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    lastChild.emit('exit', null, 'SIGTERM');
    await assert.rejects(pending, { message: 'PI helper exited unexpectedly (code null, signal SIGTERM)' });

    const next = bridge.send({ command: 'read', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await next;
  });

  it('fails the commands sent while spawning failed, and spawns again for the next one', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'connect', id: 'a' });
    lastChild.emit('error', new Error('spawn ENOENT'));
    await assert.rejects(pending, { message: 'spawn ENOENT' });
    assert.strictEqual(bridge.isRunning, false);

    const next = bridge.send({ command: 'connect', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, ok: true });
    await next;
  });

  it('replaces a helper that cannot be killed, and closes its stdin', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    const stuckChild = lastChild;
    stuckChild.kill.mock.mockImplementation(() => stuckChild.emit('error', new Error('kill EPERM')));
    stuckChild.stdin.emit('error', new Error('write EPIPE'));
    await assert.rejects(pending, { message: 'kill EPERM' });
    assert.strictEqual(stuckChild.stdin.end.mock.calls.length, 1);

    const next = bridge.send({ command: 'read', id: 'a' });
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    stuckChild.emit('exit', 0, null);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await next;
  });

  it('resolves the bundled helper again before each spawn', async () => {
    try {
      process.env.OIBUS_PI_WINDOWS_BINARY = 'first.exe';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const bridge = new PiBridge(undefined, spawnMock as any);
      const pending = bridge.send({ command: 'read', id: 'a' });
      lastChild.emit('exit', 1, null);
      await assert.rejects(pending);

      process.env.OIBUS_PI_WINDOWS_BINARY = 'second.exe';
      const next = bridge.send({ command: 'read', id: 'a' });
      lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
      await next;
      assert.deepStrictEqual(
        spawnMock.mock.calls.map(call => call.arguments[0]),
        ['first.exe', 'second.exe']
      );
    } finally {
      delete process.env.OIBUS_PI_WINDOWS_BINARY;
    }
  });

  it('stop() kills the process and rejects anything still pending', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'read', id: 'a' });
    bridge.stop();
    await assert.rejects(pending, { message: 'PI helper process was stopped' });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });

  it('ignores the late exit and error events of a stopped process', async () => {
    const bridge = createBridge();
    bridge.send({ command: 'read', id: 'a' }).catch(() => undefined);
    const stoppedChild = lastChild;
    bridge.stop();

    const pending = bridge.send({ command: 'read', id: 'a' });
    stoppedChild.emit('exit', null, 'SIGTERM');
    stoppedChild.emit('error', new Error('kill EPERM'));
    assert.strictEqual(bridge.isRunning, true);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, points: [] });
    await pending;
  });

  it('reads answers split over several chunks, and several answers in one chunk', async () => {
    const bridge = createBridge();
    const first = bridge.send({ command: 'x', id: 'a' });
    const second = bridge.send({ command: 'x', id: 'b' });
    const [answer1, answer2] = [0, 1].map(index => Buffer.from(`${JSON.stringify({ requestId: lastChild.request(index).requestId, error: 'é€' })}\r\n`));
    const all = Buffer.concat([answer1, answer2]);
    // Cut in the middle of the "é"
    const cut = all.indexOf(0xc3) + 1;
    lastChild.stdout.write(all.subarray(0, cut));
    lastChild.stdout.write(all.subarray(cut));
    assert.strictEqual((await first).error, 'é€');
    assert.strictEqual((await second).error, 'é€');
  });

  it('fails the pending requests, instead of the application, when the helper can no longer be written to', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    lastChild.stdin.emit('error', new Error('write EPIPE'));
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    lastChild.emit('exit', 3, null);
    await assert.rejects(pending, { message: 'PI helper exited unexpectedly (code 3, signal null)' });
  });

  it('fails the pending requests, and replaces the helper, when an answer is too long to be read', async () => {
    const bridge = createBridge();
    const pending = bridge.send({ command: 'x', id: 'a' });
    const failure = assert.rejects(pending, { message: 'PI helper sent an answer that cannot be read: line longer than 500000000 bytes' });
    const chunk = Buffer.alloc(100_000_000, 'a');
    for (let i = 0; i < 6; i++) {
      lastChild.stdout.write(chunk);
    }
    await failure;
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    assert.strictEqual(bridge.isRunning, false);
  });
});

describe('PiConnection', () => {
  let lastChild: FakeChildProcess;
  let spawnMock: ReturnType<typeof mock.fn>;
  const info = { name: 'PISRV1', version: '3.4.445.688', uniqueId: 'b6f3a7c2-0000-0000-0000-000000000001' };

  const connect = async (options?: Parameters<typeof PiConnection.connect>[0]) => {
    const connectPromise = PiConnection.connect(options);
    lastChild.respond({ ...lastChild.lastRequest(), ok: true, info });
    return connectPromise;
  };
  const disconnect = async (connection: PiConnection) => {
    const disconnectPromise = connection.disconnect();
    lastChild.respond({ ...lastChild.lastRequest(), ok: true });
    await disconnectPromise;
  };

  beforeEach(() => {
    spawnMock = mock.fn((_binary: string, _args: Array<string>, _options: unknown) => {
      lastChild = new FakeChildProcess();
      return lastChild;
    });
    setPlatform('win32');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    __resetSharedBridgeForTesting(() => new PiBridge('binary.exe', spawnMock as any));
  });

  afterEach(() => {
    setPlatform(originalPlatform);
    delete process.env.OIBUS_PI_WINDOWS_BINARY;
    __resetSharedBridgeForTesting();
  });

  it('rejects immediately on a non-Windows platform without touching the shared bridge', async () => {
    setPlatform('linux');
    await assert.rejects(PiConnection.connect(), { message: 'PI requires Windows' });
    assert.strictEqual(spawnMock.mock.calls.length, 0);
  });

  it('accepts a non-Windows platform when a helper binary is given (development)', async () => {
    setPlatform('linux');
    process.env.OIBUS_PI_WINDOWS_BINARY = '/path/to/helper';
    const connection = await connect();
    assert.deepStrictEqual(connection.info, info);
  });

  it('connects to the named server with the timeout and exposes the server info', async () => {
    const connectPromise = PiConnection.connect({ serverName: 'PISRV1', connectionTimeout: 5000 });
    const request = lastChild.lastRequest();
    assert.deepStrictEqual(
      { command: request.command, serverName: request.serverName, connectionTimeout: request.connectionTimeout },
      { command: 'connect', serverName: 'PISRV1', connectionTimeout: 5000 }
    );
    assert.match(request.id as string, /^[0-9a-f-]{36}$/);
    lastChild.respond({ ...request, ok: true, info });
    const connection = await connectPromise;
    assert.deepStrictEqual(connection.info, info);
  });

  it('connects to the default server when no or an empty server name is given', async () => {
    await connect();
    await connect({ serverName: '' });
    assert.deepStrictEqual(
      [lastChild.request(0), lastChild.request(1)].map(request => [request.serverName, request.connectionTimeout]),
      [
        [undefined, undefined],
        [undefined, undefined]
      ]
    );
  });

  it('releases the shared process reference when connect() itself fails', async () => {
    const failingPromise = PiConnection.connect({ serverName: 'OTHER' });
    lastChild.respond({ ...lastChild.lastRequest(), error: 'PI Data Archive "OTHER" is not in the known servers table of PI AF Client' });
    await assert.rejects(failingPromise, { message: 'PI Data Archive "OTHER" is not in the known servers table of PI AF Client' });
    assert.strictEqual(lastChild.kill.mock.calls.length, 1, 'nothing else was using the process, so it is torn down');

    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a fresh process is spawned for the next attempt');
  });

  it('rejects with a generic message when connect() fails without error', async () => {
    const failingPromise = PiConnection.connect();
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    await assert.rejects(failingPromise, { message: 'Unknown error while connecting' });
  });

  it('recordedValues() sends the time range, points, queries and options and returns the values', async () => {
    const connection = await connect();
    const readPromise = connection.recordedValues(
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T01:00:00.000Z',
      { points: ['CDT158', { name: 'CDT158', filter: "'CDT158' > 20" }], queries: ['tag:=SIN*'] },
      { pageSize: 1000, timeout: 15000 }
    );
    const request = lastChild.lastRequest();
    assert.deepStrictEqual(request, {
      command: 'read',
      id: lastChild.request(0).id,
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T01:00:00.000Z',
      points: [{ name: 'CDT158' }, { name: 'CDT158', filter: "'CDT158' > 20" }],
      queries: [{ query: 'tag:=SIN*' }],
      pageSize: 1000,
      timeout: 15000,
      requestId: request.requestId
    });
    lastChild.respond({
      requestId: request.requestId,
      points: [{ name: 'CDT158', point: 'CDT158', values: [['2026-01-01T00:00:00.000Z', 12, true]] }],
      notFound: [],
      queries: [{ query: 'tag:=SIN*', points: [] }]
    });
    assert.deepStrictEqual(await readPromise, {
      points: [{ name: 'CDT158', point: 'CDT158', values: [{ timestamp: '2026-01-01T00:00:00.000Z', value: 12, good: true }] }],
      notFound: [],
      pointsErrors: [],
      queries: [{ query: 'tag:=SIN*', points: [] }]
    });
  });

  it('recordedValues() sends empty lists and no option by default', async () => {
    const connection = await connect();
    const readPromise = connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', {});
    const request = lastChild.lastRequest();
    assert.deepStrictEqual([request.points, request.queries, request.pageSize, request.timeout], [[], [], undefined, undefined]);
    lastChild.respond({ requestId: request.requestId });
    assert.deepStrictEqual(await readPromise, { points: [], notFound: [], pointsErrors: [], queries: [] });
  });

  it('recordedValues() rejects when the helper reports a failure', async () => {
    const connection = await connect();
    const readPromise = connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['CDT158'] });
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, error: '[-10734] PINET: Broken Connection' });
    await assert.rejects(readPromise, { message: '[-10734] PINET: Broken Connection' });
  });

  it('recordedValues() rejects once the connection is closed', async () => {
    const connection = await connect();
    await disconnect(connection);
    await assert.rejects(connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', {}), {
      message: 'Connection is closed'
    });
  });

  it('sends the PI AF Server name at connect, when one is given', async () => {
    await connect({ afServerName: 'AFSRV1' });
    await connect({ afServerName: '' });
    assert.deepStrictEqual([lastChild.request(0).afServerName, lastChild.request(1).afServerName], ['AFSRV1', undefined]);
  });

  it('findPoints() finds points by name with their attributes', async () => {
    const connection = await connect();
    const findPromise = connection.findPoints({ names: ['SINUSOID', 'CDT158'], attributes: ['descriptor', 'engunits'] }, { timeout: 5000 });
    const request = lastChild.lastRequest();
    assert.deepStrictEqual(request, {
      command: 'findPoints',
      id: lastChild.request(0).id,
      names: ['SINUSOID', 'CDT158'],
      attributes: ['descriptor', 'engunits'],
      timeout: 5000,
      requestId: request.requestId
    });
    lastChild.respond({
      requestId: request.requestId,
      points: [{ name: 'SINUSOID', attributes: { descriptor: '12 Hour Sine Wave', engunits: '' } }, { name: 'CDT158' }]
    });
    assert.deepStrictEqual(await findPromise, [
      { name: 'SINUSOID', attributes: { descriptor: '12 Hour Sine Wave', engunits: '' } },
      { name: 'CDT158', attributes: {} }
    ]);
  });

  it('findPoints() finds points by name and point source filters, all of them by default', async () => {
    const connection = await connect();
    const filtered = connection.findPoints({ nameFilter: 'FIC*', sourceFilter: 'OPC' });
    const filteredRequest = lastChild.lastRequest();
    assert.deepStrictEqual(
      [filteredRequest.names, filteredRequest.nameFilter, filteredRequest.sourceFilter, filteredRequest.attributes],
      [undefined, 'FIC*', 'OPC', []]
    );
    lastChild.respond({ requestId: filteredRequest.requestId });
    assert.deepStrictEqual(await filtered, []);

    const all = connection.findPoints({ nameFilter: '', attributes: ['pointsource'] });
    const allRequest = lastChild.lastRequest();
    assert.deepStrictEqual([allRequest.nameFilter, allRequest.sourceFilter, allRequest.attributes], [undefined, undefined, ['pointsource']]);
    lastChild.respond({ requestId: allRequest.requestId, points: [{ name: 'A', attributes: { pointsource: 'R' } }] });
    assert.deepStrictEqual(await all, [{ name: 'A', attributes: { pointsource: 'R' } }]);
  });

  it('afServer() returns the PI AF Server, or null when there is none', async () => {
    const connection = await connect();
    const found = connection.afServer();
    assert.deepStrictEqual(lastChild.lastRequest().command, 'afServer');
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, afServer: { name: 'AFSRV1' } });
    assert.deepStrictEqual(await found, { name: 'AFSRV1' });

    const none = connection.afServer();
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, afServer: null });
    assert.strictEqual(await none, null);
  });

  it('afChildren() lists the databases, or the children of an AF path', async () => {
    const connection = await connect();
    const databases = connection.afChildren(null);
    const databasesRequest = lastChild.lastRequest();
    assert.deepStrictEqual([databasesRequest.command, databasesRequest.path, databasesRequest.timeout], ['afChildren', undefined, undefined]);
    lastChild.respond({ requestId: databasesRequest.requestId, nodes: [{ kind: 'database', name: 'DB', path: '\\\\AF\\DB', hasChildren: true }] });
    assert.deepStrictEqual(await databases, [{ kind: 'database', name: 'DB', path: '\\\\AF\\DB', hasChildren: true }]);

    const attribute = {
      kind: 'attribute',
      name: 'Flow',
      path: '\\\\AF\\DB\\Pump|Flow',
      hasChildren: false,
      unit: 'm3/h',
      dataReference: 'PI Point',
      piPoint: { name: 'FIC101.PV', server: 'PISRV1' }
    };
    const children = connection.afChildren('\\\\AF\\DB\\Pump', { timeout: 5000 });
    const childrenRequest = lastChild.lastRequest();
    assert.deepStrictEqual([childrenRequest.path, childrenRequest.timeout], ['\\\\AF\\DB\\Pump', 5000]);
    lastChild.respond({ requestId: childrenRequest.requestId, nodes: [attribute] });
    assert.deepStrictEqual(await children, [attribute]);

    const none = connection.afChildren('\\\\AF\\DB\\Empty');
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    assert.deepStrictEqual(await none, []);
  });

  it('afAttributes() returns the attributes with a PI point under AF paths, and what failed', async () => {
    const connection = await connect();
    const attribute = { kind: 'attribute', name: 'Flow', path: '\\\\AF\\DB\\Pump|Flow', hasChildren: false, piPoint: { name: 'FIC101.PV' } };
    const result = connection.afAttributes(['\\\\AF\\DB\\Pump', '\\\\AF\\DB\\Gone'], { timeout: 60000 });
    const request = lastChild.lastRequest();
    assert.deepStrictEqual([request.command, request.paths, request.timeout], ['afAttributes', ['\\\\AF\\DB\\Pump', '\\\\AF\\DB\\Gone'], 60000]);
    lastChild.respond({
      requestId: request.requestId,
      attributes: [attribute],
      unresolved: ['\\\\AF\\DB\\Pump|Speed'],
      unreadable: [{ error: '[-10722] PINET: Timeout on PI RPC or System Call', paths: ['\\\\AF\\DB\\Pump|Old'] }],
      errors: [{ path: '\\\\AF\\DB\\Gone', error: '"\\\\AF\\DB\\Gone" not found on the PI AF Server' }]
    });
    assert.deepStrictEqual(await result, {
      attributes: [attribute],
      unresolved: ['\\\\AF\\DB\\Pump|Speed'],
      unreadable: [{ error: '[-10722] PINET: Timeout on PI RPC or System Call', paths: ['\\\\AF\\DB\\Pump|Old'] }],
      errors: [{ path: '\\\\AF\\DB\\Gone', error: '"\\\\AF\\DB\\Gone" not found on the PI AF Server' }]
    });

    const empty = connection.afAttributes([]);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId });
    assert.deepStrictEqual(await empty, { attributes: [], unresolved: [], unreadable: [], errors: [] });
  });

  it('the browse methods reject with the error of the helper, and once the connection is closed', async () => {
    const connection = await connect();
    const failing = connection.afChildren(null);
    lastChild.respond({ requestId: lastChild.lastRequest().requestId, error: 'No default PI AF Server is set in the known servers table of PI AF Client' });
    await assert.rejects(failing, { message: 'No default PI AF Server is set in the known servers table of PI AF Client' });

    await disconnect(connection);
    await assert.rejects(connection.findPoints({}), { message: 'Connection is closed' });
    await assert.rejects(connection.afServer(), { message: 'Connection is closed' });
    await assert.rejects(connection.afAttributes([]), { message: 'Connection is closed' });
  });

  it('shares one process across two concurrent connections and answers both independently', async () => {
    const first = await connect();
    const second = await connect({ serverName: 'PISRV2' });
    assert.strictEqual(spawnMock.mock.calls.length, 1, 'only one helper process for both connections');

    const readA = first.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] });
    const readB = second.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['B'] });
    const reqA = lastChild.request(2);
    const reqB = lastChild.request(3);
    assert.notStrictEqual(reqA.id, reqB.id, 'each connection keeps its own id');

    // Answer B first, then A — order must not matter.
    lastChild.respond({ requestId: reqB.requestId, notFound: ['B'] });
    lastChild.respond({ requestId: reqA.requestId, notFound: ['A'] });
    assert.deepStrictEqual((await readB).notFound, ['B']);
    assert.deepStrictEqual((await readA).notFound, ['A']);
  });

  it('keeps the shared process alive until the last connection disconnects', async () => {
    const first = await connect();
    const second = await connect();

    await disconnect(first);
    assert.strictEqual(lastChild.kill.mock.calls.length, 0, 'still one connection using the shared process');

    await disconnect(second);
    assert.strictEqual(lastChild.kill.mock.calls.length, 1, 'process stopped once the last connection left');
  });

  it('disconnect() is idempotent', async () => {
    const connection = await connect();
    await disconnect(connection);
    await assert.doesNotReject(connection.disconnect());
    assert.strictEqual(lastChild.kill.mock.calls.length, 1);
  });

  it('disconnect() releases the shared process even when the helper is gone', async () => {
    const connection = await connect();
    const disconnectPromise = connection.disconnect();
    lastChild.emit('exit', 1, null);
    await assert.doesNotReject(disconnectPromise);

    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2, 'a fresh process is spawned for the next connection');
  });

  it('uses another process for the new connections when the helper gave up on a call still running in it', async () => {
    const connection = await connect();
    const firstChild = lastChild;
    const failing = connection.afChildren(null, { timeout: 1000 });
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, error: 'timed out', abandoned: true });
    await assert.rejects(failing, { message: 'timed out' });
    await connect();
    assert.strictEqual(spawnMock.mock.calls.length, 2);
    const disconnected = connection.disconnect();
    firstChild.respond({ requestId: firstChild.lastRequest().requestId, ok: true });
    await disconnected;
    assert.strictEqual(firstChild.kill.mock.calls.length, 1);
  });

  describe('when a call does not return', () => {
    beforeEach(() => {
      mock.timers.enable({ apis: ['setTimeout'] });
    });

    afterEach(() => {
      mock.timers.reset();
    });

    it('gives up its connection, and uses another process for the new ones', async () => {
      const connection = await connect();
      const other = await connect();
      const firstChild = lastChild;
      const id = firstChild.request(0).id;

      const stuck = assert.rejects(connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 }), { message: 'Read timed out after 30000 ms: the AF SDK does not respond' });
      mock.timers.tick(35_000 - 1);
      assert.strictEqual(firstChild.stdin.write.mock.calls.length, 3, 'still waiting');
      mock.timers.tick(1);
      await stuck;
      assert.deepStrictEqual(firstChild.lastRequest(), { command: 'disconnect', id }, 'closed should the call end after all');
      await assert.rejects(connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 }), { message: 'Not connected' });

      // The other connection still works, on the same process
      const answered = other.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 });
      firstChild.respond({ requestId: firstChild.lastRequest().requestId, points: [] });
      await answered;

      const replacement = await connect();
      assert.strictEqual(spawnMock.mock.calls.length, 2);
      const secondChild = lastChild;

      // Not waited for: the helper would not answer
      await connection.disconnect();
      assert.strictEqual(firstChild.kill.mock.calls.length, 0, 'still used by the other connection');
      const otherDisconnect = other.disconnect();
      firstChild.respond({ requestId: firstChild.lastRequest().requestId, ok: true });
      await otherDisconnect;
      assert.strictEqual(firstChild.kill.mock.calls.length, 1, 'stopped with its last connection');
      assert.strictEqual(secondChild.kill.mock.calls.length, 0);
      await disconnect(replacement);
      assert.strictEqual(secondChild.kill.mock.calls.length, 1);
    });

    it('counts the time of a call from the end of the previous one of its connection', async () => {
      const connection = await connect();
      const first = connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 });
      const second = connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 });
      mock.timers.tick(35_000 - 1);
      lastChild.respond({ requestId: lastChild.request(1).requestId, points: [] });
      await first;
      mock.timers.tick(35_000 - 1);
      lastChild.respond({ requestId: lastChild.request(2).requestId, points: [] });
      await second;
    });

    it('starts the stall timeout again, but not the timeout, each time the helper tells it goes on', async () => {
      const connection = await connect();
      const stalling = connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { stallTimeout: 30_000 });
      const { requestId } = lastChild.lastRequest();
      assert.strictEqual(lastChild.lastRequest().stallTimeout, undefined, 'applied by the driver, not by the helper');
      for (let point = 0; point < 5; point++) {
        mock.timers.tick(35_000 - 1);
        lastChild.respond({ requestId, progress: true });
        await new Promise(resolve => setImmediate(resolve));
      }
      lastChild.respond({ requestId, points: [] });
      await stalling;

      const limited = assert.rejects(connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 }), {
        message: 'Read timed out after 30000 ms: the AF SDK does not respond'
      });
      mock.timers.tick(20_000);
      lastChild.respond({ requestId: lastChild.lastRequest().requestId, progress: true });
      await new Promise(resolve => setImmediate(resolve));
      mock.timers.tick(15_000);
      await limited;
    });

    it('applies the timeouts of connect() and of the browse methods', async () => {
      const connecting = assert.rejects(PiConnection.connect({ connectionTimeout: 1000 }), {
        message: 'Connection timed out after 1000 ms: the AF SDK does not respond'
      });
      mock.timers.tick(6000);
      await connecting;
      assert.strictEqual(lastChild.kill.mock.calls.length, 1);

      for (const [browse, what] of [
        [(connection: PiConnection) => connection.findPoints({}, { stallTimeout: 1000 }), 'Point search'],
        [(connection: PiConnection) => connection.afChildren(null, { stallTimeout: 1000 }), 'AF browse'],
        [(connection: PiConnection) => connection.afAttributes([''], { stallTimeout: 1000 }), 'AF search']
      ] as const) {
        const connection = await connect();
        const browsing = assert.rejects(browse(connection), { message: `${what} timed out: PI did not give anything for 1000 ms` });
        mock.timers.tick(6000);
        await browsing;
      }
    });

    it('does not wait for it more than 10 s to disconnect', async () => {
      const connection = await connect();
      const other = await connect();
      const running = assert.rejects(connection.recordedValues('2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z', { points: ['A'] }, { timeout: 30_000 }), { message: /^Connection closed before / });
      const disconnected = connection.disconnect();
      mock.timers.tick(10_000);
      await disconnected;
      await running;
      assert.strictEqual(lastChild.kill.mock.calls.length, 0, 'still used by the other connection');
      await disconnect(other);
      assert.strictEqual(lastChild.kill.mock.calls.length, 1);
    });
  });
});
