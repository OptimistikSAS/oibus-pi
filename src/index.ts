import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BINARY_NAME = 'OIBusPiWindows.exe';
const BINARY_ENV_OVERRIDE = 'OIBUS_PI_WINDOWS_BINARY';
const EXTRACT_DIR_ENV = 'OIBUS_PI_EXTRACT_DIR';
// Kept in the error raised when the helper exits unexpectedly (the .NET runtime reports crashes there)
const MAX_STDERR_LENGTH = 4096;
/** Longest line read from the helper, in bytes. It answers with an error rather than sending one that long. */
const MAX_LINE_LENGTH = 500_000_000;
/** How long the helper may take to close a connection, in ms: past it, what the connection was running is not waited for */
const DISCONNECT_TIMEOUT = 10_000;
/** How long the helper may take to answer once the time given to a command has expired, in ms */
const ANSWER_MARGIN = 5_000;
/** Longest delay of a timer, in ms: a longer one would fire at once */
const MAX_TIMER_DELAY = 2_147_483_647;

/** The PI Data Archive a connection reads from. `version` and `uniqueId` are empty when the server does not report them. */
export interface PiServerInfo {
  name: string;
  version: string;
  uniqueId: string;
}

export interface PiConnectOptions {
  /**
   * Name of the PI Data Archive in the known servers table of PI AF Client on this machine. Not set or empty: the
   * default PI Data Archive of that table.
   */
  serverName?: string;
  /** Time to connect, in ms. Not set or 0: no timeout. Also the time to connect to the PI AF Server. */
  connectionTimeout?: number;
  /**
   * Name of the PI AF Server in the known servers table of PI AF Client on this machine, for the AF methods
   * (`afServer()`, `afChildren()`, `afAttributes()`). Not set or empty: the default PI AF Server of that table. The PI AF
   * Server is only connected by the first AF method called, never by `connect()`.
   */
  afServerName?: string;
}

/**
 * An AF SDK call cannot be cancelled: a command that times out stops before its next call. After a timeout, disconnect
 * the connection and open a new one, which does not depend on a call that may still be running.
 */
export interface PiRequestOptions {
  /** Time of the whole request, in ms. Not set or 0: no timeout. */
  timeout?: number;
  /**
   * Time PI may go without giving anything, in ms, however long the whole request takes: each point read, element walked
   * down or point found starts it again. Not set or 0: no timeout.
   */
  stallTimeout?: number;
}

export interface PiReadOptions extends PiRequestOptions {
  /** Number of events per page of the bulk calls to the PI Data Archive. Default: 20 000. */
  pageSize?: number;
}

/**
 * A PI value:
 * - numbers for numeric points (except 64-bit integers beyond `Number.MAX_SAFE_INTEGER` and non-finite numbers, given
 *   as strings so that no digit is lost);
 * - the state name for digital states, including system states such as `I/O Timeout` or `Shutdown`;
 * - ISO 8601 UTC strings for timestamp points, base64 for blobs, strings otherwise.
 */
export type PiValue = string | number | boolean | null;

export interface PiRecordedValue {
  /** ISO 8601 UTC instant, with milliseconds */
  timestamp: string;
  value: PiValue;
  /** `false` for a bad value, such as a system digital state (`I/O Timeout`, `Bad Input`...) */
  good: boolean;
}

export interface PiPointValues {
  /** Name of the point, as spelled by the PI Data Archive */
  point: string;
  values: Array<PiRecordedValue>;
}

export interface PiQueryValues {
  query: string;
  /** The filter expression of the query, as requested */
  filter?: string;
  /** The points matching the query, each with its values */
  points: Array<PiPointValues>;
  /** Set when the query or the read of its points failed: `points` is then empty */
  error?: string;
}

/**
 * A point name or a query with a filter expression: a condition in the performance equation syntax, such as
 * `'SINUSOID' > 50`, evaluated by the PI Data Archive. Only the values passing it are returned.
 */
export interface PiFilteredPoint {
  name: string;
  filter?: string;
}

export interface PiFilteredQuery {
  query: string;
  filter?: string;
}

export interface PiReadRequest {
  /** Exact point names (no wildcard; not case-sensitive), each with an optional filter expression */
  points?: Array<string | PiFilteredPoint>;
  /**
   * PI point queries (see AVEVA's "PIPoint Query Syntax"), such as `tag:=sinus*` or `pointsource:=R`, each with an
   * optional filter expression. A query without attribute name (`sinus*`) searches the point names.
   */
  queries?: Array<string | PiFilteredQuery>;
}

/** A bulk read of named points that failed: the points sharing a filter expression are read in one bulk call */
export interface PiPointsError {
  names: Array<string>;
  filter?: string;
  error: string;
}

export interface PiReadResult {
  /**
   * One entry per requested point name (and filter) found, with `name` and `filter` as requested. The points without
   * filter come first, then the points of each filter expression, in request order.
   */
  points: Array<PiPointValues & { name: string; filter?: string }>;
  /** The requested point names not found on the PI Data Archive */
  notFound: Array<string>;
  /** The bulk reads of named points that failed, one per filter expression: their points are left out of `points` */
  pointsErrors: Array<PiPointsError>;
  /** One entry per query, in request order */
  queries: Array<PiQueryValues>;
}

/**
 * The points to find: by exact names (no wildcard; not case-sensitive), or else by a name filter and a point source filter
 * (`*` and `?` wildcards), all the points when neither is set.
 */
export interface PiFindPointsRequest {
  names?: Array<string>;
  nameFilter?: string;
  sourceFilter?: string;
  /**
   * The point attributes to return with each point, loaded by the same call, such as `descriptor`, `engunits`, `pointtype`
   * or `pointsource` (see AVEVA's `PICommonPointAttributes`)
   */
  attributes?: Array<string>;
}

/** A point found, with the point attributes requested, as text (empty when not set) */
export interface PiPoint {
  name: string;
  attributes: Record<string, string>;
}

export type PiBrowseOptions = PiRequestOptions;

/** The PI AF Server the AF methods browse */
export interface AfServerInfo {
  name: string;
}

export type AfNodeKind = 'database' | 'element' | 'attribute';

/** A database, an element or an attribute of a PI AF Server */
export interface AfNode {
  kind: AfNodeKind;
  name: string;
  /** Full AF path, such as `\\AFSERVER\Database\Site\Pump 3|Flow`: what `afChildren()` and `afAttributes()` take */
  path: string;
  description?: string;
  /**
   * Whether it may have children. Always `true` for a database or an element: whether an element has attributes is not
   * known without loading them.
   */
  hasChildren: boolean;
  /** Element template of an element */
  template?: string;
  /** Default unit of measure of an attribute (its abbreviation) */
  unit?: string;
  /** .NET type of the value of an attribute, such as `Double` or `Int32` */
  valueType?: string;
  /** Data reference of an attribute, such as `PI Point`, `Formula` or `Table Lookup`; not set for a static attribute */
  dataReference?: string;
  /** Set for an excluded attribute, which has no value */
  excluded?: boolean;
  /** The PI point of an attribute with a PI Point data reference, when found, and the PI Data Archive holding it */
  piPoint?: { name: string; server?: string };
}

export interface AfAttributesResult {
  /** The attributes with a PI Point data reference found, each with its `piPoint` */
  attributes: Array<AfNode>;
  /** Paths of the attributes with a PI Point data reference whose point was not found */
  unresolved: Array<string>;
  /**
   * Paths of the attributes that could not be read, or whose PI Data Archive did not answer, by error. They are left out of
   * the other lists: whether their point exists is not known.
   */
  unreadable: Array<{ error: string; paths: Array<string> }>;
  /** The paths that could not be walked (not found, another kind of AF object, a failure of the server...), with why */
  errors: Array<{ path: string; error: string }>;
}

type RawValue = [string, PiValue, boolean];
interface RawPointValues {
  point: string;
  name?: string;
  filter?: string;
  values: Array<RawValue>;
}
interface RawPoint {
  name: string;
  attributes?: Record<string, string>;
}

/**
 * `ok` only ever appears on `connect`/`disconnect` responses. The other responses carry no `ok` at all — `error`'s
 * presence is the only failure signal. `points` holds values (`read`), or point attributes (`findPoints`).
 */
interface PiResponse {
  requestId?: string;
  ok?: boolean;
  error?: string;
  /** Next to `error`: the call that timed out is still running in the helper */
  abandoned?: boolean;
  /** Not an answer yet: the command goes on, and PI answers it */
  progress?: boolean;
  info?: PiServerInfo;
  points?: Array<RawPointValues | RawPoint>;
  afServer?: AfServerInfo | null;
  nodes?: Array<AfNode>;
  attributes?: Array<AfNode>;
  unresolved?: Array<string>;
  unreadable?: Array<{ error: string; paths: Array<string> }>;
  errors?: Array<{ path: string; error: string }>;
  notFound?: Array<string>;
  pointsErrors?: Array<PiPointsError>;
  queries?: Array<{ query: string; filter?: string; points: Array<RawPointValues>; error?: string }>;
}

// Only an x64 helper is shipped: Node.js has no 32-bit Windows release since v23, and Windows on ARM (arm64) is
// not supported.
const ARCH_FOLDERS: Partial<Record<NodeJS.Architecture, string>> = {
  x64: 'win-x64'
};

/**
 * Resolves the bundled OIBusPiWindows helper binary for the current architecture. Overridable via
 * OIBUS_PI_WINDOWS_BINARY (used to run a custom build during development).
 *
 * When the calling application is itself bundled with `pkg` (or `@yao-pkg/pkg`), `__dirname`-relative paths resolve
 * inside pkg's virtual snapshot filesystem: `fs` reads work there, but `child_process.spawn()` needs a real file. The
 * binary is then extracted first (see `extractFromPkgSnapshotIfNeeded`), into the folder named by OIBUS_PI_EXTRACT_DIR,
 * or else the local application data folder of the Windows account running the process.
 */
export function resolvePiBinaryPath(): string {
  const override = process.env[BINARY_ENV_OVERRIDE];
  if (override) {
    return override;
  }
  const archFolder = ARCH_FOLDERS[process.arch];
  if (!archFolder) {
    throw new Error(`Unsupported architecture for the PI Windows helper: ${process.arch}`);
  }
  const bundledPath = path.join(__dirname, '..', 'runtimes', archFolder, BINARY_NAME);
  return extractFromPkgSnapshotIfNeeded(bundledPath, process.env[EXTRACT_DIR_ENV] || defaultExtractDir());
}

/**
 * Where the helper is extracted by default: a folder of the Windows account running the process, that other users cannot
 * write to.
 */
function defaultExtractDir(): string {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function sha256(content: Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** Whether the file exists with exactly this SHA-256 */
function hasHash(filePath: string, hash: string): boolean {
  try {
    return sha256(fs.readFileSync(filePath)) === hash;
  } catch {
    return false;
  }
}

/**
 * Removes whatever is next to the extracted helper, except the copy another process may be writing: the helper
 * runs from a folder holding nothing else. Throws when something cannot be removed.
 */
function removeForeignFiles(extractedPath: string): void {
  const folder = path.dirname(extractedPath);
  const name = path.basename(extractedPath).toLowerCase();
  for (const entry of fs.readdirSync(folder)) {
    const entryName = entry.toLowerCase();
    if (entryName !== name && !(entryName.startsWith(`${name}.`) && /^\d+\.tmp$/.test(entryName.slice(name.length + 1)))) {
      fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
    }
  }
}

/**
 * Outside of a pkg bundle, returns the bundled path unchanged. Inside one (`process.pkg` is set), copies the binary
 * out of the snapshot to `<extractDir>/oibus-pi/<content hash>/` and returns that path.
 *
 * The folder is named after the binary's content, so that several applications on the same machine (two OIBus
 * services, for instance) share one extracted copy per helper version: Windows forbids replacing an executable while
 * it runs, so an already extracted copy is reused, and a new version goes to its own folder. A copy is written to a
 * per-process temporary name first and then renamed into place (atomic on the same volume), so that no process ever
 * spawns a partially written file; when another process won the race, its copy is used.
 *
 * An extracted copy is only ever spawned after its SHA-256 was checked against the bundled binary: a copy that was
 * altered in the extraction folder (which may be writable by other users, as a temporary folder can be) is replaced, and
 * when it cannot be replaced (another process runs it), an error is thrown instead of running it. Any other file found
 * next to it is removed.
 *
 * Exported for this package's own tests — not part of the public API.
 */
export function extractFromPkgSnapshotIfNeeded(bundledPath: string, extractDir: string = defaultExtractDir()): string {
  if (!('pkg' in process)) {
    return bundledPath;
  }
  const content = fs.readFileSync(bundledPath);
  const hash = sha256(content);
  const extractedPath = path.join(extractDir, 'oibus-pi', hash.slice(0, 16), path.basename(bundledPath));
  if (hasHash(extractedPath, hash)) {
    removeForeignFiles(extractedPath);
    return extractedPath;
  }
  fs.mkdirSync(path.dirname(extractedPath), { recursive: true });
  const tempPath = `${extractedPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content);
  try {
    fs.renameSync(tempPath, extractedPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    // Another process extracted (and may already run) the same binary in the meantime: its copy is used, once checked
    if (!fs.existsSync(extractedPath)) {
      throw error;
    }
  }
  if (!hasHash(extractedPath, hash)) {
    throw new Error(`The extracted PI helper ${extractedPath} does not match the bundled one (SHA-256 mismatch): it was not run`);
  }
  removeForeignFiles(extractedPath);
  return extractedPath;
}

/** Splits the output of the helper into lines. `node:readline` throws, where nothing can catch it, on a line too long for a string. */
class LineSplitter {
  private chunks: Array<Buffer> = [];
  private length = 0;

  /** The lines this chunk completes. Throws when a line is longer than `MAX_LINE_LENGTH`. */
  push(chunk: Buffer): Array<string> {
    const lines: Array<string> = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      this.append(chunk.subarray(start, end));
      lines.push(Buffer.concat(this.chunks, this.length).toString('utf8'));
      this.chunks = [];
      this.length = 0;
      start = end + 1;
    }
    this.append(chunk.subarray(start));
    return lines;
  }

  private append(chunk: Buffer): void {
    this.length += chunk.length;
    if (this.length > MAX_LINE_LENGTH) {
      throw new Error(`line longer than ${MAX_LINE_LENGTH} bytes`);
    }
    this.chunks.push(chunk);
  }
}

/** How long the helper may take to answer a command before its connection is given up, and the error it then fails with */
export interface AnswerLimit {
  delay: number;
  message: string;
  /** Also counts the time the command waits for the previous ones of its connection, instead of starting once they are done */
  immediate?: boolean;
  /** Starts again each time the helper tells that the command goes on */
  restarts?: boolean;
}

interface PendingRequest {
  id: string;
  limit?: AnswerLimit;
  timer?: NodeJS.Timeout;
  resolve: (response: PiResponse) => void;
  reject: (error: Error) => void;
}

/**
 * Manages exactly one OIBusPiWindows child process and multiplexes any number of concurrent logical connections over
 * it via a per-connection `id` and a per-request `requestId` for response correlation — responses can arrive out of
 * order across connections. `spawnFn` is injectable so tests can supply a fake child process.
 *
 * A call that does not return cannot be interrupted: it ends with the process running it. Its connection is then given
 * up, and the bridge retired: new connections use another process, and this one is stopped once its other connections,
 * which still work, are closed (see `acquireBridge()` and `releaseBridge()`).
 */
export class PiBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly abandonedIds = new Set<string>();
  private nextRequestId = 1;
  private stderr = '';

  /** `binaryPath`: by default, the bundled helper, resolved (extracted and checked again under pkg) before each spawn */
  constructor(
    private readonly binaryPath?: string,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  /** Number of connections using this bridge */
  references = 0;
  /** Whether a call that nothing can end is still running in the process: no new connection may use it */
  retired = false;

  get isRunning(): boolean {
    return this.child !== null;
  }

  /** Sends a command of the connection `command.id`. Past its limit, if any, the connection is given up (see `abandon()`). */
  send(command: Record<string, unknown>, limit?: AnswerLimit): Promise<PiResponse> {
    const id = String(command.id);
    if (this.abandonedIds.has(id)) {
      return Promise.reject(new Error('Not connected'));
    }
    this.ensureStarted();
    const child = this.child!;
    const requestId = String(this.nextRequestId++);
    return new Promise<PiResponse>((resolve, reject) => {
      const line = JSON.stringify({ ...command, requestId });
      const request: PendingRequest = { id, limit, resolve, reject };
      this.pending.set(requestId, request);
      if (limit?.immediate) {
        this.startTimer(request);
      } else {
        this.startNextTimer(id);
      }
      child.stdin.write(`${line}\n`);
    });
  }

  stop(): void {
    if (this.child) {
      this.child.kill();
      this.child = null;
    }
    this.failAll(new Error('PI helper process was stopped'));
  }

  /** The helper runs the commands of a connection one after the other: the time of a command starts once it is the first one left */
  private startNextTimer(id: string): void {
    for (const request of this.pending.values()) {
      if (request.id === id) {
        this.startTimer(request);
        return;
      }
    }
  }

  private startTimer(request: PendingRequest): void {
    const { id, limit } = request;
    if (limit && !request.timer) {
      request.timer = setTimeout(() => this.abandon(id, new Error(limit.message)), Math.min(limit.delay, MAX_TIMER_DELAY));
    }
  }

  /** Gives up a connection whose command does not return: fails its pending requests, and retires the bridge */
  private abandon(id: string, error: Error): void {
    this.retired = true;
    this.abandonedIds.add(id);
    // Closes the connection should the command end after all. Sent without `requestId`: nothing waits for the answer.
    this.child?.stdin.write(`${JSON.stringify({ command: 'disconnect', id })}\n`);
    for (const [requestId, request] of this.pending) {
      if (request.id === id) {
        this.pending.delete(requestId);
        clearTimeout(request.timer);
        request.reject(error);
      }
    }
  }

  private ensureStarted(): void {
    if (this.child) {
      return;
    }
    this.stderr = '';
    const child = this.spawnFn(this.binaryPath ?? resolvePiBinaryPath(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;

    const splitter = new LineSplitter();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) {
        return;
      }
      let lines: Array<string>;
      try {
        lines = splitter.push(chunk);
      } catch (error) {
        // Nothing tells the end of this answer from the next one: the process is replaced
        this.child = null;
        child.kill();
        this.failAll(new Error(`PI helper sent an answer that cannot be read: ${(error as Error).message}`));
        return;
      }
      for (const line of lines) {
        this.handleLine(line);
      }
    });
    // Without a listener, an error of these streams (writing to a helper that just exited, for instance) would crash the
    // whole application. The helper can't be used any more: its exit, handled below, fails the pending requests.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', () => child.kill());
    }
    // Always consumed, so that the helper never blocks on a full stderr pipe
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-MAX_STDERR_LENGTH);
    });
    // Events of a process already stopped (and maybe replaced by a new one) are ignored: stop() already failed its
    // pending requests, and the ones pending now belong to the new process.
    child.on('error', error => {
      if (this.child !== child) {
        return;
      }
      // Never started, or cannot be killed: the next command starts another one, and this one ends once its stdin is closed
      this.child = null;
      child.stdin.end();
      this.failAll(error);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      const details = this.stderr.trim();
      this.failAll(new Error(`PI helper exited unexpectedly (code ${code}, signal ${signal})${details ? `: ${details}` : ''}`));
    });
  }

  private handleLine(line: string): void {
    let response: PiResponse;
    try {
      response = JSON.parse(line) as PiResponse;
    } catch {
      return;
    }
    const requestId = response.requestId;
    if (!requestId) {
      return;
    }
    if (response.abandoned) {
      this.retired = true;
    }
    const pending = this.pending.get(requestId);
    if (!pending) {
      return;
    }
    if (response.progress) {
      // The command goes on: when its limit is the time without a sign of PI, it starts again
      if (pending.limit?.restarts) {
        clearTimeout(pending.timer);
        pending.timer = undefined;
        this.startTimer(pending);
      }
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    this.startNextTimer(pending.id);
    pending.resolve(response);
  }

  private failAll(error: Error): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }
}

let sharedBridge: PiBridge | null = null;
let bridgeFactory: () => PiBridge = () => new PiBridge();

function acquireBridge(): PiBridge {
  if (!sharedBridge || sharedBridge.retired) {
    sharedBridge = bridgeFactory();
  }
  sharedBridge.references++;
  return sharedBridge;
}

function releaseBridge(bridge: PiBridge): void {
  bridge.references--;
  if (bridge.references > 0) {
    return;
  }
  bridge.stop();
  if (sharedBridge === bridge) {
    sharedBridge = null;
  }
}

/**
 * Test-only seam: swaps the factory used to create the shared bridge singleton and resets reference counting. Not part
 * of the package's public API.
 */
export function __resetSharedBridgeForTesting(factory?: () => PiBridge): void {
  if (sharedBridge) {
    sharedBridge.stop();
  }
  sharedBridge = null;
  bridgeFactory = factory ?? (() => new PiBridge());
}

function toPointValues(raw: RawPointValues): PiPointValues {
  return {
    point: raw.point,
    values: raw.values.map(([timestamp, value, good]) => ({ timestamp, value, good }))
  };
}

/**
 * Builds the read result from the helper's response, where values are sent as `[timestamp, value, good]` arrays.
 * Exported for this package's own tests — not part of the public API.
 */
export function toReadResult(response: PiResponse): PiReadResult {
  return {
    points: ((response.points ?? []) as Array<RawPointValues>).map(raw => ({
      name: raw.name ?? raw.point,
      ...(raw.filter !== undefined ? { filter: raw.filter } : {}),
      ...toPointValues(raw)
    })),
    notFound: response.notFound ?? [],
    pointsErrors: response.pointsErrors ?? [],
    queries: (response.queries ?? []).map(query => ({
      query: query.query,
      ...(query.filter !== undefined ? { filter: query.filter } : {}),
      points: query.points.map(toPointValues),
      ...(query.error !== undefined ? { error: query.error } : {})
    }))
  };
}

/** The filter expression of a request entry, left out when missing or blank */
function withFilter<T extends object>(entry: T, filter: string | undefined): T & { filter?: string } {
  return filter?.trim() ? { ...entry, filter: filter.trim() } : entry;
}

/**
 * The points and queries of a request as the helper reads them: objects, with their filter expression when set.
 * Exported for this package's own tests — not part of the public API.
 */
export function toHelperRequest(request: PiReadRequest): { points: Array<PiFilteredPoint>; queries: Array<PiFilteredQuery> } {
  return {
    points: (request.points ?? []).map(point => (typeof point === 'string' ? { name: point } : withFilter({ name: point.name }, point.filter))),
    queries: (request.queries ?? []).map(query =>
      typeof query === 'string' ? { query } : withFilter({ query: query.query }, query.filter)
    )
  };
}

/** How long the helper may take to answer. No limit without timeout. */
function answerLimit(options: PiRequestOptions, what: string): AnswerLimit | undefined {
  const { timeout, stallTimeout } = options;
  if (stallTimeout && stallTimeout > 0) {
    return {
      delay: stallTimeout + ANSWER_MARGIN,
      message: `${what} timed out: PI did not give anything for ${stallTimeout} ms`,
      restarts: true
    };
  }
  return timeout && timeout > 0
    ? { delay: timeout + ANSWER_MARGIN, message: `${what} timed out after ${timeout} ms: the AF SDK does not respond` }
    : undefined;
}

/**
 * One logical connection to a PI Data Archive, through the AF SDK of the PI AF Client installed on this machine (this
 * package contains no AVEVA file). Any number of `PiConnection`s share a single OIBusPiWindows child
 * process, spawned lazily on the first `connect()` and stopped once the last connection is closed. Reads on the same
 * connection run one at a time, in call order; reads on different connections run concurrently.
 *
 * The helper connects with the Windows account running the process (PI trusts or mappings), never with a prompt.
 * The AF methods browse a PI AF Server, connected by the first of them only: many sites have a PI Data Archive alone.
 */
export class PiConnection {
  private closed = false;

  private constructor(
    private readonly id: string,
    private readonly bridge: PiBridge,
    readonly info: PiServerInfo
  ) {}

  static async connect(options: PiConnectOptions = {}): Promise<PiConnection> {
    if (process.platform !== 'win32' && !process.env[BINARY_ENV_OVERRIDE]) {
      throw new Error('PI requires Windows');
    }
    const bridge = acquireBridge();
    const id = crypto.randomUUID();
    try {
      const response = await bridge.send(
        {
          command: 'connect',
          id,
          serverName: options.serverName || undefined,
          connectionTimeout: options.connectionTimeout,
          afServerName: options.afServerName || undefined
        },
        answerLimit({ timeout: options.connectionTimeout }, 'Connection')
      );
      if (!response.ok) {
        throw new Error(response.error ?? 'Unknown error while connecting');
      }
      return new PiConnection(id, bridge, response.info!);
    } catch (error) {
      releaseBridge(bridge);
      throw error;
    }
  }

  /**
   * Reads the recorded (compressed) values of points between two ISO 8601 instants, both included, for points given by
   * exact name and for points matching PI point queries, each with an optional filter expression applied by the PI
   * Data Archive. The named points are read in one bulk call per distinct filter expression, each query in its own call.
   *
   * A point name not found, or a query or bulk read that fails, is reported in the result while the rest is still
   * read. The promise only rejects when the whole read failed (timeout, lost connection to the PI Data Archive...), with
   * the PI error message; logging it is left to the caller. After a lost connection, the next read connects again. A
   * result larger than 256 MB is refused.
   */
  async recordedValues(startTime: string, endTime: string, request: PiReadRequest, options: PiReadOptions = {}): Promise<PiReadResult> {
    const response = await this.request(
      {
        command: 'read',
        startTime,
        endTime,
        ...toHelperRequest(request),
        pageSize: options.pageSize,
        timeout: options.timeout
      },
      answerLimit(options, 'Read')
    );
    return toReadResult(response);
  }

  /**
   * The points of exact names, or else matching a name filter and a point source filter (all the points when neither is
   * set), with the point attributes requested. A name not found is left out. Finding all the points of a large PI Data
   * Archive takes time: prefer filters, and only the attributes needed.
   */
  async findPoints(request: PiFindPointsRequest, options: PiBrowseOptions = {}): Promise<Array<PiPoint>> {
    const response = await this.request(
      {
        command: 'findPoints',
        ...(request.names
          ? { names: request.names }
          : { nameFilter: request.nameFilter || undefined, sourceFilter: request.sourceFilter || undefined }),
        attributes: request.attributes ?? [],
        timeout: options.timeout
      },
      answerLimit(options, 'Point search')
    );
    return ((response.points ?? []) as Array<RawPoint>).map(point => ({ name: point.name, attributes: point.attributes ?? {} }));
  }

  /**
   * The PI AF Server the AF methods browse (the one named by `afServerName` at connect, or else the default one of the
   * known servers table), without connecting to it: null when none is named and the table has no default one.
   */
  async afServer(): Promise<AfServerInfo | null> {
    const response = await this.request({ command: 'afServer' });
    return response.afServer ?? null;
  }

  /**
   * The children of an AF object given by its full AF path: the databases of the PI AF Server when the path is null, the
   * root elements of a database, the child elements then the attributes of an element, the child attributes of an
   * attribute. The attributes with a PI Point data reference come with their `piPoint`, resolved in bulk.
   */
  async afChildren(path: string | null, options: PiBrowseOptions = {}): Promise<Array<AfNode>> {
    const response = await this.request(
      { command: 'afChildren', path: path || undefined, timeout: options.timeout },
      answerLimit(options, 'AF browse')
    );
    return response.nodes ?? [];
  }

  /**
   * The attributes with a PI Point data reference, with their PI point, under AF objects given by their full AF path (an
   * empty path: all the databases of the PI AF Server). A database or an element is walked down (its elements, their
   * attributes and child attributes); an attribute gives itself and its child attributes. Excluded attributes are left
   * out. A path that cannot be walked, an attribute that cannot be read and one whose point is not found are reported in the
   * result, and the others are still returned. The promise rejects when the PI Data Archive of the connection is lost while
   * the points are resolved. Walking a large hierarchy takes time, even though its elements are loaded in bulk.
   */
  async afAttributes(paths: Array<string>, options: PiBrowseOptions = {}): Promise<AfAttributesResult> {
    const response = await this.request({ command: 'afAttributes', paths, timeout: options.timeout }, answerLimit(options, 'AF search'));
    return {
      attributes: response.attributes ?? [],
      unresolved: response.unresolved ?? [],
      unreadable: response.unreadable ?? [],
      errors: response.errors ?? []
    };
  }

  /** Sends a command of this connection, and rejects with the helper's error when it reports one */
  private async request(command: Record<string, unknown>, limit?: AnswerLimit): Promise<PiResponse> {
    if (this.closed) {
      throw new Error('Connection is closed');
    }
    const response = await this.bridge.send({ ...command, id: this.id }, limit);
    if (response.error) {
      throw new Error(response.error);
    }
    return response;
  }

  /**
   * Closes the connection. What it is still running stops before its next call to the AF SDK, and is given up when that
   * takes more than 10 s: either way, its promise rejects.
   */
  async disconnect(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.bridge.send(
        { command: 'disconnect', id: this.id },
        { delay: DISCONNECT_TIMEOUT, message: 'Connection closed before PI answered', immediate: true }
      );
    } catch {
      // Best-effort: the helper may already be gone (crash, prior stop). Either way this connection's slot on the
      // shared bridge is released below.
    } finally {
      releaseBridge(this.bridge);
    }
  }
}
