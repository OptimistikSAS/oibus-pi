# @oibus/pi

A Windows-only npm package that reads the recorded values of a PI Data Archive, and browses its points
and the asset hierarchy of a PI AF Server: a small .NET Framework console app driving the AF SDK, plus
the TypeScript driver (`src/index.ts`) that spawns and talks to it.

The calling process spawns this package's helper itself as a local child process on demand, talks to
it over a small stdio JSON protocol, and stops it once its last connection is closed.

> **Not affiliated with AVEVA.** This package is not affiliated with, sponsored by or endorsed by
> AVEVA Group Limited. AVEVA, PI System, PI AF and PI Data Archive are trademarks of AVEVA Group
> Limited or its subsidiaries, used here only to say what the package connects to.

## Licence, and what is not included

This repository is licensed under the **Apache License 2.0**: see [LICENSE](LICENSE) and
[NOTICE](NOTICE). The published binary embeds no third-party code (see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)).

**No AVEVA file is included**, anywhere: not in this repository, its CI, the npm package or the
helper. The helper has no compile-time reference to the AF SDK: it loads the .NET Framework AF SDK
(`OSIsoft.AFSDK`) at runtime from the PI AF Client installed on the machine, and calls it by late
binding. The AF SDK is licensed by AVEVA to the machine's owner; this package neither includes it nor
grants any right to it. If you redistribute this package, do not add any AVEVA file to it.

## Requirements on the machine

- Windows x64 (`os: ["win32"]` in `package.json`: npm refuses to install it elsewhere), with .NET
  Framework 4.8, which is part of Windows 10 (1903 and later), Windows 11 and Windows Server 2022
  and later (installable on Windows Server 2016 and 2019).
- **PI AF Client**, installed by the machine's owner under its own agreement with AVEVA. It installs
  the AF SDK in the Global Assembly Cache, where the helper finds it (or else in
  `%PIHOME%\AF\PublicAssemblies\4.0`), and holds the **known servers table**: the PI Data Archives
  and PI AF Servers a connection can name, and the default ones.
- A **PI System Access (PSA) licence**: AVEVA requires one for any non-AVEVA program that reads PI
  data (AVEVA Software Schedule PI System, §3.3(b)(iv)).
- Access rights on the PI Data Archive for the **Windows account running the process** (a PI mapping
  or trust): the helper connects with Windows integrated security and never prompts for credentials.

## Install

```bash
npm install @oibus/pi
```

```ts
import { PiConnection } from '@oibus/pi';

// The default PI Data Archive of the known servers table, or one named in it
const connection = await PiConnection.connect({ serverName: 'MYPISERVER', connectionTimeout: 15_000 });
// connection.info: { name: 'MYPISERVER', version: '3.4.445.688', uniqueId: '...' }

const result = await connection.recordedValues(
  '2026-01-01T00:00:00.000Z',
  '2026-01-01T01:00:00.000Z',
  {
    points: ['SINUSOID', { name: 'CDT158', filter: "'CDT158' > 50" }],
    queries: ['tag:=BA:*', { query: 'pointsource:=R', filter: "'SINUSOID' < 10" }]
  },
  { timeout: 60_000 }
);
// result.points: [{ name: 'SINUSOID', point: 'SINUSOID', values: [{ timestamp: '2026-01-01T00:00:00.000Z', value: 12.5, good: true }, ...] }, ...]
// result.notFound: names of the requested points the server does not know
// result.queries: [{ query: 'tag:=BA:*', points: [{ point: 'BA:TEMP.1', values: [...] }, ...] }, ...]
await connection.disconnect();
```

## Reading values

`recordedValues(startTime, endTime, request, options)` returns the recorded (compressed) values
between two ISO 8601 instants, **both included** (AF SDK `RecordedValues` with the `Inside` boundary),
in bulk calls paged by event count (`pageSize`, 20 000 events by default):

- `points`: exact point names (no wildcard, not case-sensitive). Each found point gives one entry,
  with `name` as requested and `point` as spelled by the server, in request order. The names the
  server does not know are listed in `notFound`.
- `queries`: [PI point queries](https://docs.aveva.com/bundle/af-sdk/page/html/pipoint-query-syntax-overview.htm),
  such as `tag:=sinus*`, `pointsource:=R` or `tag:=BA* AND pointtype:=Float32`. A query without
  attribute name (`sinus*`) searches the point names. Each query gives one entry with the points it
  matched.

Each point or query is either a string, or an object (`{ name, filter }`, `{ query, filter }`) with a
**filter expression**: a condition in the
[performance equation syntax](https://docs.aveva.com/bundle/af-sdk/page/html/M_OSIsoft_AF_PI_PIPoint_RecordedValues.htm),
such as `'SINUSOID' > 50`, evaluated by the PI Data Archive. Only the values passing it are returned
(no `Filtered` marker), which saves the transfer of the others. A bulk call takes one filter for all
its points: the named points are read in one bulk call per distinct filter (a single call when none
has a filter), each query in its own call. The same name can be requested with several filters: each
gives its own entry, with its `filter`.

Partial failures do not fail the read: when a bulk read of named points fails (one per filter),
`pointsErrors` gives its names, filter and PI message; when a query fails, its entry has an `error`. The promise only rejects when the
whole read fails: timeout, or a lost connection to the PI Data Archive (PI errors `-10722`, `-10723`,
`-10733`, `-10734`), or a result larger than 256 MB. After a lost connection, the next read connects again.

| PI value                         | JSON value                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------- |
| Numeric (Float16/32/64, Int16/32) | number (a Float32 keeps its shortest form: `1.1`, not `1.100000023841858`)                  |
| Digital state                    | its name (`"On"`), system states included (`"I/O Timeout"`, `"Shutdown"`)                     |
| String                           | string                                                                                       |
| Timestamp                        | ISO 8601 UTC string                                                                          |
| Blob                             | base64 string                                                                                |

Each value also has `good`: `false` for a bad value, such as a system digital state. Timestamps are
ISO 8601 UTC strings with milliseconds.

## Browsing points and PI AF

The browse methods help pick the points to read. `connect()` never connects the PI AF Server: many
sites have a PI Data Archive alone. The first AF method called on a connection does.

```ts
const connection = await PiConnection.connect({ serverName: 'MYPISERVER', afServerName: 'MYAFSERVER' });

// Points by exact names, or by name and point source filters (`*` and `?`), with point attributes
const points = await connection.findPoints({ nameFilter: 'FIC*', sourceFilter: 'OPC', attributes: ['descriptor', 'engunits'] });
// [{ name: 'FIC101.PV', attributes: { descriptor: 'Pump 3 flow', engunits: 'm3/h' } }, ...]

// The PI AF Server named at connect, or else the default one of the known servers table; null when there is none
const afServer = await connection.afServer(); // { name: 'MYAFSERVER' }

// One level of the asset hierarchy: the databases (null), the root elements of a database, the child elements then
// the attributes of an element, the child attributes of an attribute
const databases = await connection.afChildren(null);
const children = await connection.afChildren(String.raw`\\MYAFSERVER\Plant\Line 1\Pump 3`);
// [{ kind: 'attribute', name: 'Flow', path: '\\\\MYAFSERVER\\Plant\\Line 1\\Pump 3|Flow', hasChildren: false, unit: 'm3/h',
//    valueType: 'Double', dataReference: 'PI Point', piPoint: { name: 'FIC101.PV', server: 'MYPISERVER' } }, ...]

// Every attribute with a PI Point data reference under AF paths (an empty path: all the databases), with its PI point
const { attributes, unresolved, unreadable, errors } = await connection.afAttributes([String.raw`\\MYAFSERVER\Plant\Line 1`]);
```

- `findPoints()` loads the point attributes asked by the same call (`descriptor`, `engunits`,
  `pointtype`, `pointsource`... see AVEVA's `PICommonPointAttributes`), as text.
- An AF attribute with a PI Point data reference comes with its `piPoint`, resolved in bulk
  (`AFAttributeList.GetPIPoint()`, substitution parameters included), and the PI Data Archive holding
  it, which may not be the connection's.
- `afAttributes()` walks a database or an element down (its elements, their attributes and child
  attributes); an element referenced under several parents is walked once, and excluded attributes
  are left out. The attributes whose point is not found are listed in `unresolved`, the ones that could not
  be read, or whose PI Data Archive did not answer, in `unreadable` (`{ error, paths }`, by error), and the paths
  that could not be walked in `errors`: the others are still returned, so check the three lists. When the PI Data
  Archive of the connection is lost while the points are resolved, the whole request fails. The elements are
  loaded in bulk, level by level (or one at a time with an AF SDK that cannot).
- `hasChildren` is always `true` for a database or an element: whether an element has attributes is only
  known by loading them.
- Finding all the points of a large PI Data Archive, or walking a large hierarchy, takes time: prefer
  filters and narrow paths.

## Timeouts

- `connectionTimeout` (ms) of `connect()`, also used to connect the PI AF Server, and `timeout` (ms) of
  `recordedValues()` and of the browse methods: the time of the whole request, enforced by the helper. An
  AF SDK call cannot be cancelled: on expiry the request stops before its next call, and the promise
  rejects (`Connection timed out after <n> ms`, `Read timed out after <n> ms`...) within a second, even
  when the current call goes on: its result is then dropped.
- `stallTimeout` (ms) of `recordedValues()` and of the browse methods: how long PI may go without giving
  anything, however long the whole request takes. Each point read, element walked down or point found starts
  it again. The promise then rejects with `<...> timed out: PI did not give anything for <n> ms`.

Not set (or 0): no timeout. The driver itself waits 5 s more, for a helper that would not answer.
`disconnect()` stops what the connection is still running before its next call, and gives it up after 10 s.

A call that does not return cannot be interrupted: only the end of the process running it ends it. So
when one is still running after a timeout, the driver **retires** the helper process: the other
connections it holds keep working, new connections get a new process, and the old one is stopped with its
last connection. After a timeout, disconnect the connection and open a new one.

## Architecture

A single .NET Framework helper process, spawned lazily on the first `connect()` call and stopped
once the last open connection disconnects, multiplexes any number of concurrent logical connections
over one stdio JSON protocol: each connection is tracked by a UUID `id`, and every request/response
carries a `requestId` so responses (which can arrive out of order across connections) get matched
back to the right caller. Commands on the same connection id run in strict arrival order, while
commands on different connection ids run concurrently. When stdin closes, the process drains all
in-flight work before exiting, for 30 s at most.

The AF SDK keeps one object per PI Data Archive in a process: connections to the same server share
it, and it is disconnected when the last of them disconnects. The same goes for the PI AF Server,
connected by the first AF method called on a connection. **Connect is idempotent**, and each command
first connects the server again if it was disconnected.

A command that loses the connection to the PI Data Archive leaves it to be disconnected, so that the next
one connects it again. The other connections may still be reading through it (PI also reports one slow
call as a network error): it is then only disconnected once they are done, and not at all when one of
them succeeds meanwhile, or at once when a second command in a row loses it.

The AF SDK is loaded once, on the first `connect()`, and every type and static member the helper uses
is checked then: a PI AF Client version without one of them is reported by name
(`The installed AF SDK has no ...`), and a machine without PI AF Client gives
`PI AF Client is not installed: ...`.

If the helper exits unexpectedly, every pending request is rejected with its exit code and the end of
what it wrote to stderr.

## Works inside a `pkg`-bundled application too

Inside a [`@yao-pkg/pkg`](https://github.com/yao-pkg/pkg) bundle, paths resolved relative to
`__dirname` point into pkg's virtual snapshot filesystem: `fs` reads them, but
`child_process.spawn()` needs a real file. So when `process.pkg` is set, `resolvePiBinaryPath()`
extracts the embedded helper to `<extract dir>/oibus-pi/<content hash>/OIBusPiWindows.exe` and spawns
it from there. The extract dir is the folder named by the `OIBUS_PI_EXTRACT_DIR` environment variable,
or else the local application data folder of the Windows account running the process (`%LOCALAPPDATA%`),
which other users cannot write to. The folder is named after the helper's content:
several applications on the same machine share one extracted copy per helper version, and an already
extracted copy is reused (Windows forbids replacing an executable while it runs).

An extracted copy is only spawned once its SHA-256 matches the embedded helper. An altered copy is
replaced; when it cannot be replaced because another process runs it, the connection fails instead of
running it. Any other file found next to the helper is removed first, so that it
runs from a folder holding nothing else. When `OIBUS_PI_EXTRACT_DIR` is set, point it to a folder only the
service account can write to (for OIBus, a folder of its data folder, for instance).

The consuming application still needs to tell `pkg` to embed the helper. Add the `runtimes/win-x64`
folder to its `pkg.assets`:

```json
"pkg": {
  "assets": ["node_modules/@oibus/pi/runtimes/win-x64/**/*"]
}
```

## Protocol

Newline-delimited JSON on stdin/stdout, requests/responses correlated by `requestId`. `ok` only ever
appears on `connect`/`disconnect`; the other responses carry no `ok` at all — `error`'s presence is
the only failure signal, and `"abandoned": true` next to it tells that a call to the AF SDK is still
running (see [Timeouts](#timeouts)). While a command goes on, `"progress": true` is sent at most once per
second: it is not the response yet. Values are sent as `[timestamp, value, good]` arrays (the TypeScript side
builds the objects). Timeouts are in milliseconds and optional; `afServerName` too.

```jsonc
{"requestId":"1","command":"connect","id":"<connection-uuid>","serverName":"MYPISERVER","connectionTimeout":15000,"afServerName":"MYAFSERVER"}
{"requestId":"2","command":"read","id":"<connection-uuid>","startTime":"2026-01-01T00:00:00.000Z","endTime":"2026-01-01T01:00:00.000Z","points":[{"name":"SINUSOID"},{"name":"CDT158","filter":"'CDT158' > 50"}],"queries":[{"query":"tag:=BA:*"}],"pageSize":20000,"timeout":60000}
{"requestId":"3","command":"findPoints","id":"<connection-uuid>","nameFilter":"FIC*","sourceFilter":"OPC","attributes":["descriptor"],"timeout":60000}
{"requestId":"4","command":"afServer","id":"<connection-uuid>"}
{"requestId":"5","command":"afChildren","id":"<connection-uuid>","path":"\\\\MYAFSERVER\\Plant"}
{"requestId":"6","command":"afAttributes","id":"<connection-uuid>","paths":["\\\\MYAFSERVER\\Plant\\Line 1"]}
{"requestId":"7","command":"disconnect","id":"<connection-uuid>"}
```

Responses:

```jsonc
{"requestId":"1","ok":true,"info":{"name":"MYPISERVER","version":"3.4.445.688","uniqueId":"..."}}
{"requestId":"2","points":[{"name":"SINUSOID","point":"SINUSOID","values":[["2026-01-01T00:00:00.000Z",12.5,true]]},{"name":"CDT158","point":"CDT158","filter":"'CDT158' > 50","values":[]}],"notFound":[],"pointsErrors":[],"queries":[{"query":"tag:=BA:*","points":[]}]}
{"requestId":"3","points":[{"name":"FIC101.PV","attributes":{"descriptor":"Pump 3 flow"}}]}
{"requestId":"4","afServer":{"name":"MYAFSERVER"}}
{"requestId":"5","nodes":[{"kind":"element","name":"Line 1","path":"\\\\MYAFSERVER\\Plant\\Line 1","hasChildren":true}]}
{"requestId":"6","attributes":[{"kind":"attribute","name":"Flow","path":"\\\\MYAFSERVER\\Plant\\Line 1\\Pump 3|Flow","hasChildren":false,"piPoint":{"name":"FIC101.PV","server":"MYPISERVER"}}],"unresolved":[],"errors":[]}
{"requestId":"7","ok":true}
{"requestId":"8","error":"[-10734] PINET: Broken Connection"}
{"requestId":"9","progress":true}
{"requestId":"9","error":"Read timed out after 60000 ms","abandoned":true}
```

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) before working on the helper.

The TypeScript side builds and its unit tests run on any platform (against a fake child process).
The helper builds on any platform with the .NET 11 SDK (it targets .NET Framework 4.8 through
Microsoft's reference assemblies package), but only runs on Windows; Node/npm versions are pinned in
`package.json`'s `devEngines` field (on Linux/macOS, install with `npm install --force`, since the
package declares `os: ["win32"]`). They are not pinned in `engines`, which is published and checked when the package
is installed: pnpm skips an optional dependency whose `engines` do not match, so an exact pin there silently drops the
package from an application built with another Node version.

```bash
npm install                 # dev dependencies (typescript, tsx, @types/node)
npm run build               # tsc -> dist/index.js + dist/index.d.ts
npm run build:runtimes      # the helper, into runtimes/win-x64/ (what gets published)
npm test                    # unit tests
```

Before each release, check the helper on a Windows machine with PI AF Client, against a PI Data
Archive the account running it can read.

## Release

Releases are made from GitHub, without running or tagging anything on a computer. As in OIBus,
[release-please](https://github.com/googleapis/release-please) prepares the version and the changelog in a
**release pull request** (`.github/workflows/release-please.yml`). Merging it starts the **Publish** workflow
(`.github/workflows/publish.yml`), which publishes this version on npm, after an approval on GitHub and one on npm,
and creates a GitHub release holding the same package.

### Publish a version

1. **Merge the release pull request**, named `chore(main): release <version>`. It is opened, then updated, each
   time a `fix` or a `feat` is merged into `main`, and changes `package.json`, `package-lock.json` and
   `CHANGELOG.md`. Click **Approve workflows to run** in it to start the CI, then approve and merge it, once the helper has
   been checked on a Windows machine (see [Development](#development)).
2. **Approve on GitHub**: a reviewer of the `npm` environment approves the `publish` job, which stages the
   version on npm.
3. **Approve on npm**: a maintainer approves the version with two-factor authentication, in the Staged Packages
   tab of npmjs.com. npm then scans it for malware: it can be installed after about 5 minutes, sometimes more.
4. **Nothing more to do**: once npm serves the package, the workflow creates the `v*` tag and the GitHub
   release, with the package and the changelog of the version.

The workflow can also be started by hand, to try again after a failure: in **Actions > Publish**, click **Run
workflow** on `main`. It publishes all that is on `main`, including what the changelog does not list yet.

Do not change the version, the changelog or the tags by hand: a change of `CHANGELOG.md` starts the workflow, which
refuses a version that already has a tag.

### Choose the version

The version is computed from the [Conventional Commits](https://www.conventionalcommits.org) merged since the last
release: a `fix` bumps the patch, a `feat` the minor, and a breaking change (`feat!`, `fix!`...) the major. Other
types (`ci`, `docs`, `chore`...) do not open a release pull request by themselves.

To choose it instead, run the workflow in **Actions > Release pull request** with the version, e.g. `1.1.0-beta.0`,
then merge the pull request before anything else: the next change merged into `main` brings back the computed
version. A pre-release version goes to the `next` dist-tag of npm instead of `latest`. After one, type the final
version in the same way. When nothing but the version changes, merge a commit with the footer
`Release-As: <version>` instead, since release-please needs a commit to release.

### When something goes wrong

| What happens                                    | What to do                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| The version is already on npm                   | Merge the release pull request first: npm never accepts a version twice    |
| The tag already exists                          | Have an administrator delete it if it was created by mistake               |
| No release pull request is opened               | Check that a `fix` or a `feat` was merged, and that the last one is published |
| `publish` cannot authenticate on npm            | Compare the trusted publisher with the settings below                      |
| `github-release` stops after waiting one hour   | Approve the version on npm, then re-run this job within 7 days             |
| npm blocks the version after its scan           | Appeal from the notification of npm: no tag or release is created          |
| The staged version must not be released         | Reject it on npm, cancel the workflow, merge the fix and start it by hand  |
| A faulty version has been released              | Deprecate it with `npm deprecate`, and publish a fixed one                 |

### Settings it relies on

On GitHub, in the settings of the repository:

- **Environments > `npm`**: required reviewers, deployments from the `main` branch only, no bypass for the
  administrators.
- **Rules**: `main` only changes through a reviewed pull request that passes the CI, and a `v*` tag cannot be
  moved or deleted. The workflow has to be allowed to create these tags.
- **Actions > General**: read-only workflow token by default, and GitHub Actions allowed to create pull requests,
  for the release pull request.

On npmjs.com, in the settings of the package:

- **Trusted publisher**: GitHub Actions, repository `OptimistikSAS/oibus-pi`, workflow `publish.yml`,
  environment `npm`, allowed to stage a version but not to publish it directly. The environment and the
  allowed actions can be edited. Another repository or workflow file needs a new publisher, which expires when
  it has not published within 2 days: create it right before a release.
- **Publishing access**: two-factor authentication required, and tokens that bypass it disallowed.

In the settings of the `oibus` organization, two-factor authentication is enforced for its members.

### How the workflow is built

It has three jobs, so that nothing installed from npm ever runs with the right to publish:

- `build`, on a Windows runner, with read access only:
  1. `npm run build:runtimes` — the helper.
  2. `npm run build` (the TypeScript side), then the unit tests.
  3. `npm pack`: the tarball is handed over to the next jobs.
- `publish`, which holds the OIDC token of npm Trusted Publishing: it installs nothing, and only runs
  `npm stage publish` on this tarball (scoped public package — `publishConfig.access` in `package.json`
  is already set to `"public"`).
- `github-release`, with the right to write to the repository: it checks that npm serves this very tarball,
  then creates the tag and the release.

The actions are pinned to a commit: a tag can be moved.

`dist/` and `runtimes/` are gitignored (built fresh by CI at publish time, never committed).
