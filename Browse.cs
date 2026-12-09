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
        public Connection(object server, string afServerName, int connectionTimeout)
        {
            Server = server;
            AfServerName = afServerName;
            ConnectionTimeout = connectionTimeout;
        }

        public object Server { get; }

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

        private static readonly string[] AfObjectKinds = { "database", "element", "attribute" };

        /// <summary>
        /// The points of exact names (`names`), or else matching a name filter and a point source filter (`nameFilter`,
        /// `sourceFilter`, with the `*` and `?` wildcards, all points by default), each with the point attributes named in
        /// `attributes` (such as descriptor, engunits, pointtype, pointsource), as text.
        /// </summary>
        private static Dictionary<string, object> HandleFindPoints(string id, Dictionary<string, object> request)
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

            try
            {
                return WithTimeout(
                    () =>
                    {
                        var sdk = Sdk.Value;
                        EnsureConnected(connection.Server);
                        var attributeNames = attributes.Count > 0 ? attributes : null;
                        var points = names != null
                            ? sdk.FindPointsByName(connection.Server, names, attributeNames)
                            : sdk.FindPointsByFilter(
                                connection.Server,
                                string.IsNullOrEmpty(nameFilter) ? "*" : nameFilter,
                                string.IsNullOrEmpty(sourceFilter) ? "*" : sourceFilter,
                                attributeNames
                            );
                        return new Dictionary<string, object> { ["points"] = points.Select(point => PointNode(point, attributes)).ToList() };
                    },
                    timeout,
                    $"Point search timed out after {timeout} ms"
                );
            }
            catch (Exception ex) when (IsConnectionError(ex))
            {
                DisconnectServer(connection.Server);
                throw;
            }
        }

        private static Dictionary<string, object> PointNode(object pointObject, IList<string> attributes)
        {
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
        private static Dictionary<string, object> HandleAfChildren(string id, Dictionary<string, object> request)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var path = GetString(request, "path");
            var timeout = GetMilliseconds(request, "timeout");
            return WithTimeout(
                () => new Dictionary<string, object> { ["nodes"] = AfChildren(connection, path) },
                timeout,
                $"AF browse timed out after {timeout} ms"
            );
        }

        private static List<object> AfChildren(Connection connection, string path)
        {
            dynamic system = ConnectedSystem(connection);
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
                    nodes.Add(ElementNode(element));
                }
            }
            if (kind == "element" || kind == "attribute")
            {
                attributes.AddRange(((IEnumerable)((dynamic)target).Attributes).Cast<object>());
            }
            nodes.AddRange(AttributeNodes(attributes));
            return nodes;
        }

        /// <summary>
        /// The attributes with a PI Point data reference under AF objects given by their full AF path (all the databases of
        /// the PI AF Server when the path is empty): a database or an element is walked down, its elements and their
        /// attributes, child attributes included; an attribute gives itself and its child attributes. Each attribute comes
        /// with its PI point, resolved in bulk. An element met twice (an element can be referenced under several parents) is
        /// walked once; excluded attributes are left out.
        ///
        /// The attributes whose PI point is not found are listed by path in `unresolved`, and the paths that could not be
        /// walked in `errors`: the others are still returned.
        /// </summary>
        private static Dictionary<string, object> HandleAfAttributes(string id, Dictionary<string, object> request)
        {
            if (!Connections.TryGetValue(id, out Connection connection))
            {
                return NotConnected();
            }
            var paths = GetStrings(request, "paths") ?? new List<string>();
            var timeout = GetMilliseconds(request, "timeout");
            return WithTimeout(() => AfAttributes(connection, paths), timeout, $"AF search timed out after {timeout} ms");
        }

        private static Dictionary<string, object> AfAttributes(Connection connection, IList<string> paths)
        {
            dynamic system = ConnectedSystem(connection);
            var attributes = new List<object>();
            // By path: AF objects are equal when their IDs are, and the attributes built from an attribute template may share
            // its ID from one element to the next
            var seenAttributes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var visitedElements = new HashSet<Guid>();
            var errors = new List<object>();
            foreach (var path in paths)
            {
                try
                {
                    if (string.IsNullOrEmpty(path))
                    {
                        foreach (object database in (IEnumerable)system.Databases)
                        {
                            CollectChildren(database, "database", attributes, seenAttributes, visitedElements);
                        }
                        continue;
                    }
                    var target = FindAfObject(path, out string kind);
                    CollectChildren(target, kind, attributes, seenAttributes, visitedElements);
                }
                catch (Exception ex)
                {
                    errors.Add(new Dictionary<string, object> { ["path"] = path, ["error"] = Message(ex) });
                }
            }

            var pointAttributes = attributes.Where(IsPiPointAttribute).ToList();
            var points = ResolvePoints(pointAttributes);
            var found = new List<object>();
            var unresolved = new List<object>();
            foreach (var attribute in pointAttributes)
            {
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

        private static void CollectChildren(object target, string kind, List<object> attributes, HashSet<string> seenAttributes, HashSet<Guid> visitedElements)
        {
            switch (kind)
            {
                case "database":
                    foreach (object element in (IEnumerable)((dynamic)target).Elements)
                    {
                        CollectElement(element, attributes, seenAttributes, visitedElements);
                    }
                    break;
                case "element":
                    CollectElement(target, attributes, seenAttributes, visitedElements);
                    break;
                default:
                    CollectAttribute(target, attributes, seenAttributes);
                    break;
            }
        }

        private static void CollectElement(object elementObject, List<object> attributes, HashSet<string> seenAttributes, HashSet<Guid> visitedElements)
        {
            dynamic element = elementObject;
            if (!visitedElements.Add((Guid)element.ID))
            {
                return;
            }
            foreach (object attribute in (IEnumerable)element.Attributes)
            {
                CollectAttribute(attribute, attributes, seenAttributes);
            }
            foreach (object child in (IEnumerable)element.Elements)
            {
                CollectElement(child, attributes, seenAttributes, visitedElements);
            }
        }

        private static void CollectAttribute(object attributeObject, List<object> attributes, HashSet<string> seenAttributes)
        {
            dynamic attribute = attributeObject;
            if (!seenAttributes.Add(PathOf(attributeObject)))
            {
                return;
            }
            attributes.Add(attributeObject);
            if (TryGet(() => (bool)attribute.HasChildren))
            {
                foreach (object child in (IEnumerable)attribute.Attributes)
                {
                    CollectAttribute(child, attributes, seenAttributes);
                }
            }
        }

        /// <summary>The nodes of attributes, with the PI point of the ones with a PI Point data reference</summary>
        private static List<object> AttributeNodes(IList<object> attributes)
        {
            var points = ResolvePoints(attributes.Where(IsPiPointAttribute).ToList());
            return attributes.Select(attribute => (object)AttributeNode(attribute, points.TryGetValue(PathOf(attribute), out var point) ? point : null)).ToList();
        }

        /// <summary>
        /// The PI points of attributes with a PI Point data reference, by full AF path of the attribute, in one bulk call. The
        /// attributes the bulk call did not resolve (all of them when it fails, so that one attribute cannot hide the points
        /// of the others) are resolved one by one. An attribute whose point is not found is left out.
        /// </summary>
        private static IDictionary<string, object> ResolvePoints(IList<object> attributes)
        {
            IDictionary<string, object> points;
            try
            {
                points = Sdk.Value.ResolvePoints(attributes);
            }
            catch (Exception)
            {
                points = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            }
            foreach (var attribute in attributes)
            {
                var path = PathOf(attribute);
                if (points.ContainsKey(path))
                {
                    continue;
                }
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
        /// An element. It has children when it has child elements (HasChildren) or else attributes, which are then loaded to
        /// be counted; when that fails, it is said to have some, and expanding it tells.
        /// </summary>
        private static Dictionary<string, object> ElementNode(object elementObject)
        {
            dynamic element = elementObject;
            bool hasChildren;
            try
            {
                hasChildren = (bool)element.HasChildren || (int)element.Attributes.Count > 0;
            }
            catch (Exception)
            {
                hasChildren = true;
            }
            return Compact(
                new Dictionary<string, object>
                {
                    ["kind"] = "element",
                    ["name"] = (string)element.Name,
                    ["path"] = (string)element.GetPath(),
                    ["description"] = TryGet(() => (string)element.Description),
                    ["template"] = TryGet(() => NameOf((object)element.Template)),
                    ["hasChildren"] = hasChildren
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
