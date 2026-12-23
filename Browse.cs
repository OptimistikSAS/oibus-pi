using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace OIBusPiWindows
{
    /// <summary>A logical connection: its PI Data Archive, and its PI AF Server once an AF command used it</summary>
    internal sealed class Connection
    {
        public Connection(SharedServer shared, string afServerName, int connectionTimeout)
        {
            Shared = shared;
            AfServerName = afServerName;
            ConnectionTimeout = connectionTimeout;
        }

        /// <summary>The PI Data Archive, shared with the other connections to it</summary>
        public SharedServer Shared { get; }

        /// <summary>The PI AF Server named at connect, or null for the default one of the known servers table</summary>
        public string AfServerName { get; }

        public int ConnectionTimeout { get; }

        /// <summary>The PI AF Server, found at the first AF command (PISystem)</summary>
        public object System { get; set; }
    }

    /// <summary>
    /// The commands browsing what a PI System holds: the points of the PI Data Archive, and the asset hierarchy of the PI AF
    /// Server (databases, elements and their attributes).
    ///
    /// PI AF is optional: many sites have a PI Data Archive alone. The PI AF Server of a connection is found and connected
    /// only by the first AF command, never at connect, and shared by the logical connections to it like the PI Data
    /// Archives. It is disconnected when the last of them disconnects.
    /// </summary>
    internal static partial class Program
    {
        private const string PiPointDataReference = "PI Point";

        // Number of elements loaded by one call to the PI AF Server
        private const int ElementBatchSize = 1_000;

        // Number of attributes whose PI point is resolved by one call
        private const int AttributeBatchSize = 1_000;

        private static readonly string[] AfObjectKinds = { "database", "element", "attribute" };

        /// <summary>
        /// The points of exact names (`names`), or else matching a name filter and a point source filter (`nameFilter`,
        /// `sourceFilter`, with the `*` and `?` wildcards, all points by default), each with the point attributes named in
        /// `attributes` (such as descriptor, engunits, pointtype, pointsource), as text.
        /// </summary>
        private static Dictionary<string, object> HandleFindPoints(string id, Dictionary<string, object> request, Operation operation)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var names = GetStrings(request, "names");
            var nameFilter = GetString(request, "nameFilter");
            var sourceFilter = GetString(request, "sourceFilter");
            var attributes = GetStrings(request, "attributes") ?? new List<string>();
            var timeout = GetMilliseconds(request, "timeout");

            var server = connection.Shared.Server;
            return UseServer(
                connection.Shared,
                () => WithTimeout(
                    () =>
                    {
                        var sdk = Sdk.Value;
                        EnsureConnected(server);
                        operation.Step();
                        var attributeNames = attributes.Count > 0 ? attributes : null;
                        var points = names != null
                            ? sdk.FindPointsByName(server, names, attributeNames)
                            : sdk.FindPointsByFilter(
                                server,
                                string.IsNullOrEmpty(nameFilter) ? "*" : nameFilter,
                                string.IsNullOrEmpty(sourceFilter) ? "*" : sourceFilter,
                                attributeNames,
                                operation.Step
                            );
                        return new Dictionary<string, object> { ["points"] = points.Select(point => PointNode(point, attributes, operation)).ToList() };
                    },
                    timeout,
                    $"Point search timed out after {timeout} ms",
                    operation
                )
            );
        }

        private static Dictionary<string, object> PointNode(object pointObject, IList<string> attributes, Operation operation)
        {
            operation.Step();
            dynamic point = pointObject;
            var node = new Dictionary<string, object> { ["name"] = (string)point.Name };
            if (attributes.Count > 0)
            {
                var values = new Dictionary<string, object>();
                foreach (var attribute in attributes)
                {
                    var value = TryGet(() => (object)point.GetAttribute(attribute));
                    values[attribute] = value == null ? "" : Convert.ToString(value, CultureInfo.InvariantCulture);
                }
                node["attributes"] = values;
            }
            return node;
        }

        /// <summary>The PI AF Server of the connection, without connecting to it: null when none is named and there is no default one</summary>
        private static Dictionary<string, object> HandleAfServer(string id)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            object system = Sdk.Value.FindSystem(connection.AfServerName);
            return new Dictionary<string, object>
            {
                ["afServer"] = system == null ? null : new Dictionary<string, object> { ["name"] = (string)((dynamic)system).Name }
            };
        }

        /// <summary>
        /// The children of an AF object, given by its full AF path: the databases of the PI AF Server when no path is given,
        /// the root elements of a database, the child elements then the attributes of an element, the child attributes of an
        /// attribute.
        /// </summary>
        private static Dictionary<string, object> HandleAfChildren(string id, Dictionary<string, object> request, Operation operation)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var path = GetString(request, "path");
            var timeout = GetMilliseconds(request, "timeout");
            return WithTimeout(
                () => new Dictionary<string, object> { ["nodes"] = AfChildren(connection, path, operation) },
                timeout,
                $"AF browse timed out after {timeout} ms",
                operation
            );
        }

        private static List<object> AfChildren(Connection connection, string path, Operation operation)
        {
            dynamic system = ConnectedSystem(connection);
            operation.Step();
            var nodes = new List<object>();
            if (string.IsNullOrEmpty(path))
            {
                foreach (object database in (IEnumerable)system.Databases)
                {
                    nodes.Add(DatabaseNode(database));
                }
                return nodes;
            }

            var target = FindAfObject(path, out string kind);
            var attributes = new List<object>();
            if (kind == "database" || kind == "element")
            {
                foreach (object element in (IEnumerable)((dynamic)target).Elements)
                {
                    operation.Step();
                    nodes.Add(ElementNode(element));
                }
            }
            if (kind == "element" || kind == "attribute")
            {
                attributes.AddRange(((IEnumerable)((dynamic)target).Attributes).Cast<object>());
            }
            nodes.AddRange(AttributeNodes(attributes, operation));
            return nodes;
        }

        /// <summary>
        /// The attributes with a PI Point data reference under AF objects given by their full AF path (all the databases of
        /// the PI AF Server when the path is empty): a database or an element is walked down, its elements and their
        /// attributes, child attributes included; an attribute gives itself and its child attributes. Each attribute comes
        /// with its PI point, resolved in bulk. An element met twice (an element can be referenced under several parents) is
        /// walked once; excluded attributes are left out. The elements are loaded in bulk, level by level (see LoadHierarchy).
        ///
        /// The attributes whose PI point is not found are listed by path in `unresolved`, and the paths that could not be
        /// walked in `errors`: the others are still returned.
        /// </summary>
        private static Dictionary<string, object> HandleAfAttributes(string id, Dictionary<string, object> request, Operation operation)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var paths = GetStrings(request, "paths") ?? new List<string>();
            var timeout = GetMilliseconds(request, "timeout");
            return WithTimeout(() => AfAttributes(connection, paths, operation), timeout, $"AF search timed out after {timeout} ms", operation);
        }

        /// <summary>What a walk down the hierarchy collects</summary>
        private sealed class Walk
        {
            public Walk(Operation operation)
            {
                Operation = operation;
            }

            public Operation Operation { get; }

            public List<object> Attributes { get; } = new List<object>();

            // By path: AF objects are equal when their IDs are, and the attributes built from an attribute template may share
            // its ID from one element to the next
            public HashSet<string> SeenAttributes { get; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            public HashSet<Guid> VisitedElements { get; } = new HashSet<Guid>();

            /// <summary>The elements loaded in bulk by id, kept for as long as the walk needs them</summary>
            public Dictionary<Guid, object> LoadedElements { get; } = new Dictionary<Guid, object>();
        }

        private static Dictionary<string, object> AfAttributes(Connection connection, IList<string> paths, Operation operation)
        {
            dynamic system = ConnectedSystem(connection);
            operation.Step();
            var walk = new Walk(operation);
            var errors = new List<object>();
            foreach (var path in paths)
            {
                try
                {
                    if (string.IsNullOrEmpty(path))
                    {
                        foreach (object database in (IEnumerable)system.Databases)
                        {
                            CollectChildren(database, "database", walk);
                        }
                        continue;
                    }
                    var target = FindAfObject(path, out string kind);
                    CollectChildren(target, kind, walk);
                }
                catch (Exception ex) when (!(ex is CommandFailedException))
                {
                    errors.Add(new Dictionary<string, object> { ["path"] = path, ["error"] = Message(ex) });
                }
            }

            var pointAttributes = walk.Attributes.Where(IsPiPointAttribute).ToList();
            var points = ResolvePoints(pointAttributes, operation);
            var found = new List<object>();
            var unresolved = new List<object>();
            foreach (var attribute in pointAttributes)
            {
                operation.Step();
                if (points.TryGetValue(PathOf(attribute), out var point))
                {
                    found.Add(AttributeNode(attribute, point));
                }
                else
                {
                    unresolved.Add(PathOf(attribute));
                }
            }
            return new Dictionary<string, object> { ["attributes"] = found, ["unresolved"] = unresolved, ["errors"] = errors };
        }

        private static void CollectChildren(object target, string kind, Walk walk)
        {
            switch (kind)
            {
                case "database":
                    var elements = ((IEnumerable)((dynamic)target).Elements).Cast<object>().ToList();
                    LoadHierarchy(elements, walk);
                    foreach (var element in elements)
                    {
                        CollectElement(element, walk);
                    }
                    break;
                case "element":
                    LoadHierarchy(new List<object> { target }, walk);
                    CollectElement(target, walk);
                    break;
                default:
                    CollectAttribute(target, walk);
                    break;
            }
        }

        /// <summary>
        /// Loads elements and everything below them, level by level and in bulk: walking them down otherwise asks the PI AF
        /// Server for one element at a time, twice (its attributes, then its child elements). Only an optimization: when it is
        /// not possible or fails, the walk loads what is missing, and reports the errors that matter.
        /// </summary>
        private static void LoadHierarchy(List<object> elements, Walk walk)
        {
            var sdk = Sdk.Value;
            if (!sdk.CanLoadElements)
            {
                return;
            }
            try
            {
                var level = elements;
                while (level.Count > 0)
                {
                    var toLoad = new List<object>();
                    foreach (var element in level)
                    {
                        var id = (Guid)((dynamic)element).ID;
                        if (!walk.VisitedElements.Contains(id) && !walk.LoadedElements.ContainsKey(id))
                        {
                            walk.LoadedElements[id] = element;
                            toLoad.Add(element);
                        }
                    }
                    level = new List<object>();
                    for (var index = 0; index < toLoad.Count; index += ElementBatchSize)
                    {
                        var batch = toLoad.GetRange(index, Math.Min(ElementBatchSize, toLoad.Count - index));
                        sdk.LoadElements(batch);
                        walk.Operation.Step();
                        foreach (var element in batch)
                        {
                            level.AddRange(((IEnumerable)((dynamic)element).Elements).Cast<object>());
                        }
                    }
                }
            }
            catch (Exception ex) when (!(ex is CommandFailedException))
            {
                // Best effort, see above
            }
        }

        private static void CollectElement(object elementObject, Walk walk)
        {
            dynamic element = elementObject;
            if (!walk.VisitedElements.Add((Guid)element.ID))
            {
                return;
            }
            walk.Operation.Step();
            foreach (object attribute in (IEnumerable)element.Attributes)
            {
                CollectAttribute(attribute, walk);
            }
            foreach (object child in (IEnumerable)element.Elements)
            {
                CollectElement(child, walk);
            }
        }

        private static void CollectAttribute(object attributeObject, Walk walk)
        {
            dynamic attribute = attributeObject;
            if (!walk.SeenAttributes.Add(PathOf(attributeObject)))
            {
                return;
            }
            walk.Attributes.Add(attributeObject);
            if (TryGet(() => (bool)attribute.HasChildren))
            {
                foreach (object child in (IEnumerable)attribute.Attributes)
                {
                    CollectAttribute(child, walk);
                }
            }
        }

        /// <summary>The nodes of attributes, with the PI point of the ones with a PI Point data reference</summary>
        private static List<object> AttributeNodes(IList<object> attributes, Operation operation)
        {
            var points = ResolvePoints(attributes.Where(IsPiPointAttribute).ToList(), operation);
            return attributes.Select(attribute => (object)AttributeNode(attribute, points.TryGetValue(PathOf(attribute), out var point) ? point : null)).ToList();
        }

        /// <summary>
        /// The PI points of attributes with a PI Point data reference, by full AF path of the attribute, in bulk and by batches.
        /// The attributes a bulk call did not resolve (its whole batch when it fails, so that one attribute cannot hide the
        /// points of the others) are resolved one by one. An attribute whose point is not found is left out.
        /// </summary>
        private static IDictionary<string, object> ResolvePoints(IList<object> attributes, Operation operation)
        {
            var points = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            for (var index = 0; index < attributes.Count; index += AttributeBatchSize)
            {
                try
                {
                    foreach (var resolved in Sdk.Value.ResolvePoints(attributes.Skip(index).Take(AttributeBatchSize).ToList()))
                    {
                        points[resolved.Key] = resolved.Value;
                    }
                }
                catch (Exception)
                {
                    // Resolved one by one below
                }
                operation.Step();
            }
            foreach (var attribute in attributes)
            {
                var path = PathOf(attribute);
                if (points.ContainsKey(path))
                {
                    continue;
                }
                operation.Step();
                var point = TryGet(() => (object)((dynamic)attribute).PIPoint);
                if (point != null)
                {
                    points[path] = point;
                }
            }
            return points;
        }

        private static string PathOf(object afObject)
        {
            return (string)((dynamic)afObject).GetPath();
        }

        private static bool IsPiPointAttribute(object attributeObject)
        {
            dynamic attribute = attributeObject;
            var dataReference = TryGet(() => NameOf((object)attribute.DataReferencePlugIn));
            return string.Equals(dataReference, PiPointDataReference, StringComparison.OrdinalIgnoreCase) && !TryGet(() => (bool)attribute.IsExcluded);
        }

        private static Dictionary<string, object> DatabaseNode(object databaseObject)
        {
            dynamic database = databaseObject;
            return Compact(
                new Dictionary<string, object>
                {
                    ["kind"] = "database",
                    ["name"] = (string)database.Name,
                    ["path"] = (string)database.GetPath(),
                    ["description"] = TryGet(() => (string)database.Description),
                    ["hasChildren"] = true
                }
            );
        }

        /// <summary>
        /// An element. It is always said to have children: whether it has attributes is not known without loading them, with
        /// one more call to the PI AF Server for each element. Expanding it tells.
        /// </summary>
        private static Dictionary<string, object> ElementNode(object elementObject)
        {
            dynamic element = elementObject;
            return Compact(
                new Dictionary<string, object>
                {
                    ["kind"] = "element",
                    ["name"] = (string)element.Name,
                    ["path"] = (string)element.GetPath(),
                    ["description"] = TryGet(() => (string)element.Description),
                    ["template"] = TryGet(() => NameOf((object)element.Template)),
                    ["hasChildren"] = true
                }
            );
        }

        private static Dictionary<string, object> AttributeNode(object attributeObject, object pointObject)
        {
            dynamic attribute = attributeObject;
            var node = new Dictionary<string, object>
            {
                ["kind"] = "attribute",
                ["name"] = (string)attribute.Name,
                ["path"] = (string)attribute.GetPath(),
                ["description"] = TryGet(() => (string)attribute.Description),
                ["hasChildren"] = TryGet(() => (bool)attribute.HasChildren),
                ["unit"] = TryGet(() => UnitOf((object)attribute.DefaultUOM)),
                ["valueType"] = TryGet(() => ((Type)attribute.Type)?.Name),
                ["dataReference"] = TryGet(() => NameOf((object)attribute.DataReferencePlugIn))
            };
            if (TryGet(() => (bool)attribute.IsExcluded))
            {
                node["excluded"] = true;
            }
            if (pointObject != null)
            {
                dynamic point = pointObject;
                node["piPoint"] = Compact(
                    new Dictionary<string, object> { ["name"] = (string)point.Name, ["server"] = TryGet(() => (string)point.Server.Name) }
                );
            }
            return Compact(node);
        }

        /// <summary>
        /// The AF object of a full AF path, and its kind: database, element or attribute. Fails when the path is not found or
        /// names another kind of object.
        /// </summary>
        private static object FindAfObject(string path, out string kind)
        {
            var target = Sdk.Value.FindObject(path) ?? throw new AfSdkException($"\"{path}\" not found on the PI AF Server");
            kind = AfKind(target) ?? throw new AfSdkException($"\"{path}\" is not a database, an element or an attribute");
            return target;
        }

        /// <summary>database, element or attribute, from the AF SDK type of the object or of one of its base types; null otherwise</summary>
        private static string AfKind(object afObject)
        {
            for (var type = afObject.GetType(); type != null; type = type.BaseType)
            {
                switch (type.FullName)
                {
                    case "OSIsoft.AF.AFDatabase":
                        return AfObjectKinds[0];
                    case "OSIsoft.AF.Asset.AFElement":
                        return AfObjectKinds[1];
                    case "OSIsoft.AF.Asset.AFAttribute":
                        return AfObjectKinds[2];
                }
            }
            return null;
        }

        /// <summary>The PI AF Server of the connection, connected (again when it was disconnected)</summary>
        private static object ConnectedSystem(Connection connection)
        {
            lock (connection)
            {
                if (connection.System == null)
                {
                    object system = Sdk.Value.FindSystem(connection.AfServerName)
                        ?? throw new AfSdkException("No default PI AF Server is set in the known servers table of PI AF Client");
                    lock (SystemReferences)
                    {
                        SystemReferences[system] = SystemReferences.TryGetValue(system, out int count) ? count + 1 : 1;
                    }
                    connection.System = system;
                }
            }
            var timeout = connection.ConnectionTimeout;
            WithTimeout(() => EnsureSystemConnected(connection.System), timeout, $"Connection to the PI AF Server timed out after {timeout} ms");
            return connection.System;
        }

        private static bool EnsureSystemConnected(object systemObject)
        {
            dynamic system = systemObject;
            lock (systemObject)
            {
                object connectionInfo = system.ConnectionInfo;
                if (connectionInfo == null || !(bool)((dynamic)connectionInfo).IsConnected)
                {
                    // Windows integrated security of the account running the helper; never a credential prompt
                    system.Connect(false, null);
                }
            }
            return true;
        }

        /// <summary>Releases the PI AF Server of a connection closed, and disconnects it when no other connection uses it</summary>
        private static void ReleaseSystem(Connection connection)
        {
            object system;
            lock (connection)
            {
                system = connection.System;
                connection.System = null;
            }
            if (system == null)
            {
                return;
            }
            lock (SystemReferences)
            {
                var count = SystemReferences.TryGetValue(system, out int references) ? references - 1 : 0;
                if (count > 0)
                {
                    SystemReferences[system] = count;
                    return;
                }
                SystemReferences.Remove(system);
            }
            try
            {
                lock (system)
                {
                    ((dynamic)system).Disconnect();
                }
            }
            catch (Exception)
            {
                // Best effort: the connection may already be gone
            }
        }

        private static string NameOf(object afObject)
        {
            return afObject == null ? null : (string)((dynamic)afObject).Name;
        }

        private static string UnitOf(object uom)
        {
            return uom == null ? null : (string)((dynamic)uom).Abbreviation;
        }

        /// <summary>The entries with a value: the missing ones are left out of the JSON</summary>
        private static Dictionary<string, object> Compact(Dictionary<string, object> node)
        {
            foreach (var key in node.Where(entry => entry.Value == null || (entry.Value is string text && text.Length == 0)).Select(entry => entry.Key).ToList())
            {
                node.Remove(key);
            }
            return node;
        }
    }
}
