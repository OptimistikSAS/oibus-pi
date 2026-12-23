using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace OIBusPiWindows
{
    /// <summary>
    /// A single process shared by every caller of this package's PiBridge/PiConnection. Each logical connection is keyed
    /// by a UUID `id` and bound to a PI Data Archive of the known servers table.
    ///
    /// Commands on the same connection id run in the order they arrived, while commands on different ids run
    /// concurrently. Every request/response carries a `requestId` for out-of-order correlation. stdin/stdout are read and
    /// written as UTF-8 explicitly: the console code page would otherwise garble non-ASCII point names.
    ///
    /// The AF SDK keeps one PIServer object per PI Data Archive in the process: logical connections to the same server
    /// share it. It is disconnected when its last logical connection disconnects, or when it is broken (see UseServer).
    /// </summary>
    internal static partial class Program
    {
        private const int DefaultPageSize = 20_000;
        private const long MaxSafeInteger = 9_007_199_254_740_991; // Number.MAX_SAFE_INTEGER on the JavaScript side

        // The longest response sent, in bytes: a JavaScript string cannot hold much more (about 512 million characters), and
        // the caller needs several times that memory to parse it
        internal const int MaxResponseLength = 256_000_000;

        // How long the commands still running may take to end once stdin is closed
        private const int DrainTimeoutMs = 30_000;

        // How long a command that timed out may take to stop, between two calls to the AF SDK
        private const int StopTimeoutMs = 1_000;

        // Number of values of a point converted between two steps of a command (see Operation)
        private const int ValuesPerStep = 5_000;

        // PI network errors after which the connection to the server is unusable: the server is disconnected (see UseServer),
        // and the next command connects it again.
        private static readonly string[] ConnectionErrorCodes = { "[-10722]", "[-10723]", "[-10733]", "[-10734]" };

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 16 };
        private static readonly Lazy<AfSdk> Sdk = new Lazy<AfSdk>(AfSdk.Load, LazyThreadSafetyMode.ExecutionAndPublication);
        private static readonly ConcurrentDictionary<string, Connection> Connections = new ConcurrentDictionary<string, Connection>();
        private static readonly Dictionary<object, SharedServer> Servers = new Dictionary<object, SharedServer>();
        private static readonly Dictionary<object, int> SystemReferences = new Dictionary<object, int>();
        private static readonly ConcurrentDictionary<string, Task> LastOperationByConnection = new ConcurrentDictionary<string, Task>();
        // The commands not ended yet, with their connection id: stopped when it is closed
        private static readonly ConcurrentDictionary<Operation, string> PendingOperations = new ConcurrentDictionary<Operation, string>();
        private static readonly object StdoutLock = new object();
        private static StreamWriter stdout;

        private static int Main()
        {
            // A command blocks its threads for as long as PI takes to answer. Past its minimum, the thread pool only adds about
            // one thread per second: with one thread per CPU (the default), a few slow servers would hold back all the others.
            ThreadPool.GetMinThreads(out var minWorkerThreads, out var minCompletionPortThreads);
            ThreadPool.SetMinThreads(Math.Max(minWorkerThreads, 64), minCompletionPortThreads);

            var utf8 = new UTF8Encoding(false);
            using (var stdin = new StreamReader(Console.OpenStandardInput(), utf8))
            using (stdout = new StreamWriter(Console.OpenStandardOutput(), utf8))
            {
                string line;
                while ((line = stdin.ReadLine()) != null)
                {
                    if (line.Length > 0)
                    {
                        ScheduleLine(line);
                    }
                }
                // Drain everything chained per connection before exiting: a short-lived piped run could otherwise hit stdin EOF
                // and return before its own dispatched work executed. PI may never answer, though: past the time limit the
                // process kills itself, or it would outlive the application that started it.
                var drain = Task.WhenAll(LastOperationByConnection.Values.ToArray()).ContinueWith(
                    _ =>
                    {
                        foreach (var id in Connections.Keys.ToList())
                        {
                            Disconnect(id);
                        }
                    },
                    TaskScheduler.Default
                );
                if (Task.WaitAny(new[] { drain }, DrainTimeoutMs) < 0)
                {
                    Process.GetCurrentProcess().Kill();
                }
            }
            return 0;
        }

        private static void ScheduleLine(string line)
        {
            Dictionary<string, object> request;
            string requestId;
            string id;
            try
            {
                request = Json.Deserialize<Dictionary<string, object>>(line) ?? throw new FormatException("Empty request");
                requestId = GetString(request, "requestId");
                id = GetString(request, "id") ?? "";
            }
            catch (Exception ex)
            {
                WriteResponse(Failure(ex), null);
                return;
            }

            var command = new Operation(() =>
            {
                if (requestId != null)
                {
                    WriteResponse(new Dictionary<string, object> { ["progress"] = true }, requestId);
                }
            });
            if (GetString(request, "command") == "disconnect")
            {
                // Nothing waits for the previous commands of a connection being closed: the one running stops before its next
                // call to the AF SDK, and the ones waiting are not run
                foreach (var pending in PendingOperations.Where(entry => entry.Value == id))
                {
                    pending.Key.Stop();
                }
            }
            else
            {
                PendingOperations[command] = id;
            }

            // Only the thread reading stdin adds operations
            var previous = LastOperationByConnection.TryGetValue(id, out var last) ? last : Task.CompletedTask;
            var operation = previous.ContinueWith(_ => ProcessRequest(request, requestId, command), TaskScheduler.Default);
            LastOperationByConnection[id] = operation;
            // Forgotten once done, unless another command follows it: connection ids are never reused
            operation.ContinueWith(
                done => ((ICollection<KeyValuePair<string, Task>>)LastOperationByConnection).Remove(new KeyValuePair<string, Task>(id, done)),
                TaskScheduler.Default
            );
        }

        private static void ProcessRequest(Dictionary<string, object> request, string requestId, Operation operation)
        {
            Dictionary<string, object> response;
            try
            {
                operation.Step();
                var command = GetString(request, "command");
                var id = GetString(request, "id") ?? "";
                switch (command)
                {
                    case "connect":
                        response = HandleConnect(id, request);
                        break;
                    case "read":
                        response = HandleRead(id, request, operation);
                        break;
                    case "findPoints":
                        response = HandleFindPoints(id, request, operation);
                        break;
                    case "afServer":
                        response = HandleAfServer(id);
                        break;
                    case "afChildren":
                        response = HandleAfChildren(id, request, operation);
                        break;
                    case "afAttributes":
                        response = HandleAfAttributes(id, request, operation);
                        break;
                    case "disconnect":
                        Disconnect(id);
                        response = new Dictionary<string, object> { ["ok"] = true };
                        break;
                    default:
                        response = new Dictionary<string, object> { ["error"] = $"Unknown command '{command}'" };
                        break;
                }
            }
            catch (Exception ex)
            {
                response = Failure(ex);
            }
            finally
            {
                PendingOperations.TryRemove(operation, out _);
            }
            WriteLine(operation.KeepReporting(() => ToLine(response, requestId)));
        }

        private static void WriteResponse(Dictionary<string, object> response, string requestId)
        {
            WriteLine(ToLine(response, requestId));
        }

        private static string ToLine(Dictionary<string, object> response, string requestId)
        {
            string json;
            try
            {
                json = Serialize(response, requestId);
                if (Encoding.UTF8.GetByteCount(json) > MaxResponseLength)
                {
                    json = Serialize(Failure(Operation.ResultTooLarge()), requestId);
                }
            }
            catch (Exception ex)
            {
                // Always answered: the caller would otherwise wait for this response forever
                json = Serialize(Failure(ex), requestId);
            }
            return json;
        }

        private static void WriteLine(string json)
        {
            lock (StdoutLock)
            {
                stdout.WriteLine(json);
                stdout.Flush();
            }
        }

        private static string Serialize(Dictionary<string, object> response, string requestId)
        {
            if (requestId != null)
            {
                response["requestId"] = requestId;
            }
            return Json.Serialize(response);
        }

        /// <summary>
        /// AF SDK and timeout errors carry a meaningful message on their own (PI errors start with their code, such as
        /// "[-10722] PINET: Timeout on PI RPC or System Call"); anything else is prefixed with its type.
        /// </summary>
        private static Dictionary<string, object> Failure(Exception ex)
        {
            var response = new Dictionary<string, object> { ["error"] = Message(ex) };
            if (ex is CommandTimeoutException timeout && timeout.Abandoned)
            {
                response["abandoned"] = true;
            }
            return response;
        }

        private static string Message(Exception ex)
        {
            if (ex is AggregateException aggregate && aggregate.InnerExceptions.Count == 1)
            {
                ex = aggregate.InnerExceptions[0];
            }
            var meaningful = ex is AfSdkException
                || ex is CommandFailedException
                || ex is TimeoutException
                || (ex.GetType().Namespace ?? "").StartsWith("OSIsoft.", StringComparison.Ordinal)
                || ex.Message.StartsWith("[-", StringComparison.Ordinal);
            return meaningful ? ex.Message : $"{ex.GetType().Name}: {ex.Message}";
        }

        /// <summary>
        /// Idempotent: a connection already open is checked (and connected again if the server was disconnected). The
        /// server is the one named by `serverName` in the known servers table of PI AF Client, or its default one.
        /// </summary>
        private static Dictionary<string, object> HandleConnect(string id, Dictionary<string, object> request)
        {
            var timeout = GetMilliseconds(request, "connectionTimeout");
            object server;
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                server = (object)Sdk.Value.FindServer(GetString(request, "serverName"));
                WithTimeout(() => EnsureConnected(server), timeout, $"Connection timed out after {timeout} ms");
                lock (Servers)
                {
                    if (!Servers.TryGetValue(server, out var shared))
                    {
                        shared = new SharedServer(server);
                        Servers[server] = shared;
                    }
                    shared.References++;
                    Connections[id] = new Connection(shared, GetString(request, "afServerName"), timeout);
                }
            }
            else
            {
                server = connection.Shared.Server;
                WithTimeout(() => EnsureConnected(server), timeout, $"Connection timed out after {timeout} ms");
            }

            dynamic piServer = server;
            return new Dictionary<string, object>
            {
                ["ok"] = true,
                ["info"] = new Dictionary<string, object>
                {
                    ["name"] = TryGet(() => (string)piServer.Name),
                    ["version"] = TryGet(() => (string)piServer.ServerVersion),
                    ["uniqueId"] = TryGet(() => (string)piServer.UniqueID)
                }
            };
        }

        private static bool EnsureConnected(object serverObject)
        {
            dynamic server = serverObject;
            lock (serverObject)
            {
                if (!(bool)server.ConnectionInfo.IsConnected)
                {
                    // Windows integrated security of the account running the helper; never a credential prompt
                    server.Connect(false);
                }
            }
            return true;
        }

        private static void Disconnect(string id)
        {
            if (!Connections.TryRemove(id, out Connection connection))
            {
                return;
            }
            ReleaseSystem(connection);
            var shared = connection.Shared;
            lock (Servers)
            {
                shared.References--;
                if (shared.References > 0)
                {
                    return;
                }
                Servers.Remove(shared.Server);
            }
            DisconnectServer(shared.Server);
        }

        /// <summary>
        /// Runs a command on a PI Data Archive that others may be using at the same time. When it fails on a lost connection,
        /// the server has to be disconnected before it can be connected again, which would also fail the other commands: a
        /// slow call is reported as such (-10722) while they still get their answers. So it is disconnected:
        /// - at once when no other command uses it, or when this one started after another had already lost the connection;
        /// - otherwise once the last command using it ends, unless one of them succeeded meanwhile.
        /// </summary>
        private static T UseServer<T>(SharedServer shared, Func<T> command)
        {
            bool alreadyBroken;
            lock (shared)
            {
                shared.Running++;
                alreadyBroken = shared.Broken;
            }
            var succeeded = false;
            var lost = false;
            try
            {
                var result = command();
                succeeded = true;
                return result;
            }
            catch (Exception ex) when (IsConnectionError(ex))
            {
                lost = true;
                throw;
            }
            finally
            {
                // Under the lock, so that no command starts on a connection about to be closed
                lock (shared)
                {
                    shared.Running--;
                    shared.Broken = lost || (shared.Broken && !succeeded);
                    if (shared.Broken && (shared.Running == 0 || (lost && alreadyBroken)))
                    {
                        shared.Broken = false;
                        DisconnectServer(shared.Server);
                    }
                }
            }
        }

        private static void DisconnectServer(object serverObject)
        {
            // Held for long only by a connection in progress, which may never end: there is then nothing to disconnect
            if (!Monitor.TryEnter(serverObject, StopTimeoutMs))
            {
                return;
            }
            try
            {
                ((dynamic)serverObject).Disconnect();
            }
            catch (Exception)
            {
                // Best effort: the connection may already be gone
            }
            finally
            {
                Monitor.Exit(serverObject);
            }
        }

        /// <summary>
        /// Reads the recorded values of points between two instants (both included), for points given by exact name and
        /// for points matching PI point queries, each with an optional filter expression (performance equation syntax),
        /// applied by the PI Data Archive: only the values passing it are returned.
        ///
        /// A bulk call takes one filter for all its points: the named points are read in one bulk call per distinct filter
        /// (one call when no point has a filter), and each query in its own call. A group or a query that fails is reported
        /// in the response, and the others are still read. A lost connection to the server fails the whole read: the server
        /// is disconnected (see UseServer), and the next command connects it again.
        /// </summary>
        private static Dictionary<string, object> HandleRead(string id, Dictionary<string, object> request, Operation operation)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var server = connection.Shared.Server;
            var startTime = GetInstant(request, "startTime");
            var endTime = GetInstant(request, "endTime");
            var points = GetFiltered(request, "points", "name");
            var queries = GetFiltered(request, "queries", "query");
            var pageSize = GetMilliseconds(request, "pageSize");
            var timeout = GetMilliseconds(request, "timeout");

            return UseServer(
                connection.Shared,
                () => WithTimeout(
                    () => Read(server, startTime, endTime, points, queries, pageSize > 0 ? pageSize : DefaultPageSize, operation),
                    timeout,
                    $"Read timed out after {timeout} ms",
                    operation
                )
            );
        }

        private static Dictionary<string, object> NotConnected()
        {
            return new Dictionary<string, object> { ["error"] = "Not connected" };
        }

        private static Dictionary<string, object> Read(
            object server,
            DateTime startTime,
            DateTime endTime,
            List<KeyValuePair<string, string>> points,
            List<KeyValuePair<string, string>> queries,
            int pageSize,
            Operation operation
        )
        {
            var sdk = Sdk.Value;
            EnsureConnected(server);
            operation.Step();

            var found = new List<object>();
            var notFound = new List<string>();
            var pointsErrors = new List<object>();
            // One bulk call per distinct filter, in the order of their first point
            foreach (var group in points.GroupBy(point => point.Value))
            {
                var filter = group.Key;
                var names = group.Select(point => point.Key).Distinct().ToList();
                try
                {
                    var pointObjects = sdk.FindPointsByName(server, names);
                    // PI point names are not case-sensitive: the server returns its own spelling
                    var foundNames = new HashSet<string>(pointObjects.Select(point => (string)((dynamic)point).Name), StringComparer.OrdinalIgnoreCase);
                    operation.Step();
                    // The name of each point as spelled by the server, and its values
                    var valuesByPoint = new Dictionary<string, KeyValuePair<string, List<object>>>(StringComparer.OrdinalIgnoreCase);
                    sdk.RecordedValues(pointObjects, startTime, endTime, pageSize, filter, (point, values) =>
                    {
                        operation.Step();
                        if (!valuesByPoint.ContainsKey(point))
                        {
                            valuesByPoint[point] = new KeyValuePair<string, List<object>>(point, PointValues(point, values, operation));
                        }
                    });
                    foreach (var name in names)
                    {
                        if (!foundNames.Contains(name))
                        {
                            if (!notFound.Contains(name))
                            {
                                notFound.Add(name);
                            }
                            continue;
                        }
                        if (!valuesByPoint.TryGetValue(name, out var point))
                        {
                            point = new KeyValuePair<string, List<object>>(name, new List<object>());
                        }
                        var result = new Dictionary<string, object> { ["name"] = name, ["point"] = point.Key, ["values"] = point.Value };
                        found.Add(WithFilter(result, filter));
                    }
                }
                catch (Exception ex) when (!FailsCommand(ex))
                {
                    pointsErrors.Add(WithFilter(new Dictionary<string, object> { ["names"] = names, ["error"] = Message(ex) }, filter));
                }
            }

            var queryResults = new List<object>();
            foreach (var query in queries)
            {
                var queryResult = WithFilter(new Dictionary<string, object> { ["query"] = query.Key }, query.Value);
                try
                {
                    var pointObjects = sdk.FindPointsByQuery(server, query.Key, operation.Step);
                    operation.Step();
                    var queryPoints = new List<object>();
                    sdk.RecordedValues(pointObjects, startTime, endTime, pageSize, query.Value, (point, values) =>
                    {
                        operation.Step();
                        queryPoints.Add(new Dictionary<string, object> { ["point"] = point, ["values"] = PointValues(point, values, operation) });
                    });
                    queryResult["points"] = queryPoints;
                }
                catch (Exception ex) when (!FailsCommand(ex))
                {
                    queryResult["points"] = new object[0];
                    queryResult["error"] = Message(ex);
                }
                queryResults.Add(queryResult);
            }

            return new Dictionary<string, object>
            {
                ["points"] = found,
                ["notFound"] = notFound,
                ["pointsErrors"] = pointsErrors,
                ["queries"] = queryResults
            };
        }

        private static Dictionary<string, object> WithFilter(Dictionary<string, object> result, string filter)
        {
            if (filter != null)
            {
                result["filter"] = filter;
            }
            return result;
        }

        /// <summary>The values of a point, each as [timestamp, value, good]</summary>
        private static List<object> PointValues(string point, IEnumerable values, Operation operation)
        {
            operation.AddLength(point.Length);
            var result = new List<object>();
            foreach (dynamic value in values)
            {
                DateTime timestamp = value.Timestamp.UtcTime;
                object raw = ToJson((object)value.Value);
                bool good = value.IsGood;
                result.Add(new[] { FormatInstant(timestamp), raw, good });
                // The least it takes: a timestamp of 24 characters, "true", a character of value and the punctuation
                operation.AddLength(35 + (raw is string text ? text.Length : 0));
                if (result.Count % ValuesPerStep == 0)
                {
                    operation.Step();
                }
            }
            return result;
        }

        /// <summary>
        /// JSON representation of a PI value:
        /// - numbers as JSON numbers, except 64-bit integers beyond JavaScript's safe range and non-finite floating-point
        ///   values, sent as strings so that no digit is silently lost; a single-precision float keeps its shortest
        ///   representation (1.1, not 1.100000023841858);
        /// - digital states (AFEnumerationValue) by their name, such as "On" or "I/O Timeout";
        /// - timestamps as ISO 8601 UTC strings, binary data in base64, anything else as its invariant-culture string.
        /// </summary>
        private static object ToJson(object value)
        {
            var invariant = CultureInfo.InvariantCulture;
            switch (value)
            {
                case null:
                case DBNull _:
                    return null;
                case string text:
                    return text;
                case bool boolean:
                    return boolean;
                case sbyte _:
                case byte _:
                case short _:
                case ushort _:
                case int _:
                case uint _:
                    return Convert.ToInt64(value, invariant);
                case long number:
                    return number >= -MaxSafeInteger && number <= MaxSafeInteger ? (object)number : number.ToString(invariant);
                case ulong number:
                    return number <= MaxSafeInteger ? (object)number : number.ToString(invariant);
                case float number:
                    return float.IsNaN(number) || float.IsInfinity(number)
                        ? (object)number.ToString(invariant)
                        : double.Parse(number.ToString("R", invariant), invariant);
                case double number:
                    return double.IsNaN(number) || double.IsInfinity(number) ? (object)number.ToString("R", invariant) : number;
                case decimal number:
                    return number;
                case DateTime dateTime:
                    return FormatInstant(dateTime.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(dateTime, DateTimeKind.Utc) : dateTime.ToUniversalTime());
                case byte[] bytes:
                    return Convert.ToBase64String(bytes);
            }
            if (value.GetType().FullName == "OSIsoft.AF.Asset.AFEnumerationValue")
            {
                return (string)((dynamic)value).Name;
            }
            return Convert.ToString(value, invariant);
        }

        private static bool IsConnectionError(Exception ex)
        {
            var text = ex.ToString();
            return ConnectionErrorCodes.Any(code => text.Contains(code));
        }

        /// <summary>Whether an error fails a whole command, even when only a part of it met it</summary>
        private static bool FailsCommand(Exception ex)
        {
            return ex is CommandFailedException || IsConnectionError(ex);
        }

        /// <summary>
        /// Runs an action for a limited time. An AF SDK call cannot be interrupted: past the timeout, the operation (if any)
        /// is told to stop before its next call. When it does not within a second, it is abandoned: it goes on in the
        /// background, its result dropped, and the caller is told (see CommandTimeoutException).
        /// </summary>
        private static T WithTimeout<T>(Func<T> action, int timeoutMs, string timeoutMessage, Operation operation = null)
        {
            if (timeoutMs <= 0)
            {
                return action();
            }
            var task = Task.Run(action);
            try
            {
                if (!task.Wait(timeoutMs))
                {
                    operation?.Stop();
                    var ended = Task.WaitAny(new Task[] { task }, operation == null ? 0 : StopTimeoutMs) >= 0;
                    task.ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted);
                    throw new CommandTimeoutException(timeoutMessage, !ended);
                }
                return task.Result;
            }
            catch (AggregateException ex) when (ex.InnerExceptions.Count == 1)
            {
                ExceptionDispatchInfo.Capture(ex.InnerExceptions[0]).Throw();
                throw;
            }
        }

        private static string FormatInstant(DateTime utc)
        {
            return utc.ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss'.'fff'Z'", CultureInfo.InvariantCulture);
        }

        private static T TryGet<T>(Func<T> getter)
        {
            try
            {
                return getter();
            }
            catch (Exception)
            {
                return default;
            }
        }

        private static string GetString(Dictionary<string, object> request, string key)
        {
            return request.TryGetValue(key, out var value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
        }

        /// <summary>
        /// The entries of a list of `{ [nameKey]: string, filter?: string }` objects, as (name, filter) pairs, the filter
        /// null when missing or blank. A plain string entry is a name without filter.
        /// </summary>
        private static List<KeyValuePair<string, string>> GetFiltered(Dictionary<string, object> request, string key, string nameKey)
        {
            var result = new List<KeyValuePair<string, string>>();
            if (!request.TryGetValue(key, out var value) || value == null)
            {
                return result;
            }
            foreach (var item in (IEnumerable)value)
            {
                if (item is Dictionary<string, object> entry)
                {
                    var filter = GetString(entry, "filter");
                    result.Add(new KeyValuePair<string, string>(GetString(entry, nameKey) ?? "", string.IsNullOrWhiteSpace(filter) ? null : filter.Trim()));
                }
                else
                {
                    result.Add(new KeyValuePair<string, string>(Convert.ToString(item, CultureInfo.InvariantCulture), null));
                }
            }
            return result;
        }

        /// <summary>The strings of a list, null when missing</summary>
        private static List<string> GetStrings(Dictionary<string, object> request, string key)
        {
            if (!request.TryGetValue(key, out var value) || value == null)
            {
                return null;
            }
            return ((IEnumerable)value).Cast<object>().Select(item => Convert.ToString(item, CultureInfo.InvariantCulture)).ToList();
        }

        private static int GetMilliseconds(Dictionary<string, object> request, string key)
        {
            if (!request.TryGetValue(key, out var value) || value == null)
            {
                return 0;
            }
            var number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return (int)Math.Max(0, Math.Min(int.MaxValue, number));
        }

        private static DateTime GetInstant(Dictionary<string, object> request, string key)
        {
            var text = GetString(request, key) ?? throw new FormatException($"Missing {key}");
            return DateTime.Parse(text, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
        }
    }
}
