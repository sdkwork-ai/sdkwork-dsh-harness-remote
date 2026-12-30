(() => { function createRemoteSwitch(React) { var primitives=(()=>{var __defProp=Object.defineProperty;var __getOwnPropDesc=Object.getOwnPropertyDescriptor;var __getOwnPropNames=Object.getOwnPropertyNames;var __hasOwnProp=Object.prototype.hasOwnProperty;var __export=(target,all)=>{for(var name in all)__defProp(target,name,{get:all[name],enumerable:!0})},__copyProps=(to,from,except,desc)=>{if(from&&typeof from=="object"||typeof from=="function")for(let key of __getOwnPropNames(from))!__hasOwnProp.call(to,key)&&key!==except&&__defProp(to,key,{get:()=>from[key],enumerable:!(desc=__getOwnPropDesc(from,key))||desc.enumerable});return to};var __toCommonJS=mod=>__copyProps(__defProp({},"__esModule",{value:!0}),mod);var Switch_exports={};__export(Switch_exports,{Switch:()=>Switch});function r(e){var t,f,n="";if(typeof e=="string"||typeof e=="number")n+=e;else if(typeof e=="object")if(Array.isArray(e)){var o=e.length;for(t=0;t<o;t++)e[t]&&(f=r(e[t]))&&(n&&(n+=" "),n+=f)}else for(f in e)e[f]&&(n&&(n+=" "),n+=f);return n}function clsx(){for(var e,t,f=0,n="",o=arguments.length;f<o;f++)(e=arguments[f])&&(t=r(e))&&(n&&(n+=" "),n+=t);return n}var clsx_default=clsx;var Switch_default={switch:"Switch_switch",thumb:"Switch_thumb"};function Switch({checked,onChange,label,disabled=!1,title,className,autoFocus,describedBy}){return React.createElement("button",{type:"button",role:"switch","aria-checked":checked,"aria-label":label,"aria-describedby":describedBy,title,disabled,autoFocus,className:clsx_default(Switch_default.switch,className),onClick:()=>{onChange(!checked)}},React.createElement("span",{className:Switch_default.thumb}))}return __toCommonJS(Switch_exports);})();

return primitives.Switch }
"use strict";
(() => {
  // packages/plugin/src/client/page-globals.ts
  function harnessPage() {
    let parent = window.parent;
    try {
      if (parent !== void 0 && parent !== window && window.__ModuleLoader__ !== void 0 && parent.__ModuleLoader__ === window.__ModuleLoader__) return parent;
    } catch {
    }
    return window;
  }
  var page = harnessPage(), pageDocument = page.document ?? (typeof document > "u" ? void 0 : document);
  var Element = page.Element, KeyboardEvent = page.KeyboardEvent, EventSource = page.EventSource, CustomEvent = page.CustomEvent, MutationObserver = page.MutationObserver, ResizeObserver = page.ResizeObserver, Request = page.Request, Response = page.Response, ReadableStream = page.ReadableStream, Error = page.Error ?? globalThis.Error;

  // packages/plugin/src/control-route.ts
  var CONTROL_RPC_PREFIX = "/ds-harness-remote", STATUS_STREAM_ENDPOINT = "status.events";
  var STATUS_STREAM_PATH = `${CONTROL_RPC_PREFIX}/${STATUS_STREAM_ENDPOINT}`;

  // packages/protocol/dist/format.js
  function formatWorkspaceUploadBytes(bytes) {
    return !Number.isFinite(bytes) || bytes <= 0 ? "0 B" : bytes >= 1024 ** 3 ? `${(bytes / 1073741824).toFixed(2).replace(/\.?0+$/, "")} GiB` : bytes >= 1024 ** 2 ? `${(bytes / 1048576).toFixed(2).replace(/\.?0+$/, "")} MiB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1).replace(/\.?0+$/, "")} KiB` : `${Math.floor(bytes)} B`;
  }

  // packages/plugin/src/remote-upload-client.ts
  var REMOTE_UPLOAD_MAX_BYTES = 192 * 1024 * 1024;
  function installRemoteUploadCarrier(service, feed, original, baseUrl, t) {
    let upload = createRemoteUploadFetch(original, baseUrl, t), previous, post = async (request) => {
      let response = await upload(request.path, {
        method: "POST",
        body: request.body,
        headers: request.headers,
        signal: request.signal,
        ...request.body instanceof ReadableStream ? { duplex: "half" } : {}
      });
      return { status: response.status, body: await response.text() };
    }, restore = () => {
      previous !== void 0 && service.post === post && (service.post = previous), previous = void 0;
    }, unsubscribe = feed.subscribe((status) => {
      status.controlUnavailable || (status.mode === "local" && restore(), status.mode === "remote" && previous === void 0 && (previous = service.post, service.post = post));
    });
    return () => {
      unsubscribe(), restore();
    };
  }
  function createRemoteUploadFetch(original, baseUrl, t) {
    let sequence = 0, control = async (method, payload, signal) => {
      let rpcId = `remote-upload-${++sequence}`, response = await original(new URL(`${CONTROL_RPC_PREFIX.slice(1)}/${method}`, baseUrl), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "client-request", rpcId, method, payload }),
        signal
      });
      if (!response.ok) throw new Error(`Remote upload control failed (HTTP ${response.status}).`);
      let envelope = await response.json();
      if (envelope.type !== "server-response" || envelope.rpcId !== rpcId || envelope.result?.ok !== !0) {
        let details = envelope.result?.error?.details, bytes = details?.uploadLimitBytes;
        if (t && envelope.rpcId === rpcId && typeof bytes == "number" && Number.isSafeInteger(bytes) && bytes > 0) {
          let size = formatWorkspaceUploadBytes(bytes);
          throw new Error(t(details?.relay ? "relayUploadTooLarge" : "uploadTooLarge", { size }));
        }
        throw new Error(envelope.result?.error?.message ?? "Remote upload requires an updated Host plugin.");
      }
      return envelope.result.value;
    };
    return async (input, init) => {
      let url = new URL(input instanceof Request ? input.url : String(input), baseUrl), target = new URL("api/session/uploadFileBinary", baseUrl);
      if (url.origin !== target.origin || url.pathname !== target.pathname) return original(input, init);
      let source = input instanceof Request ? input : void 0;
      if ((init?.method ?? source?.method ?? "GET").toUpperCase() !== "POST") return original(input, init);
      let signal = AbortSignal.any([init?.signal ?? source?.signal ?? new AbortController().signal, AbortSignal.timeout(6e4)]), status = await control("status", {}, signal);
      if (status.mode !== "remote" || !status.connected) throw new Error("Remote Host is disconnected. Reconnect before uploading a file.");
      let sessionId = url.searchParams.get("sessionId"), mediaType = url.searchParams.get("mediaType");
      if (!sessionId || mediaType !== null && !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType))
        throw new Error("A Session and a supported image media type, when provided, are required.");
      if (status.backend && status.backend !== "harness") {
        let prefix = status.backend === "antigravity" ? "acp" : status.backend;
        if (!sessionId.startsWith(prefix + ":")) throw new Error("The selected upload backend changed.");
      }
      let reader = (source ? new Request(source, init) : new Request(url, init)).body?.getReader(), abortRead = () => {
        reader?.cancel(signal.reason).catch(() => {
        });
      };
      signal.addEventListener("abort", abortRead, { once: !0 });
      let chunks = [], size = 0;
      try {
        for (; reader !== void 0; ) {
          signal.throwIfAborted();
          let next = await reader.read();
          if (next.done) break;
          if (size += next.value.byteLength, size > REMOTE_UPLOAD_MAX_BYTES) throw new Error("Remote upload exceeds the Remote transfer safety limit.");
          chunks.push(next.value);
        }
      } finally {
        signal.removeEventListener("abort", abortRead), await reader?.cancel().catch(() => {
        }), reader?.releaseLock();
      }
      signal.throwIfAborted();
      let binary = "";
      for (let chunk of chunks) for (let i = 0; i < chunk.length; i += 32768) binary += String.fromCharCode(...chunk.subarray(i, i + 32768));
      let result = await control("plugin.route", { route: "api/session/uploadFileBinary", targetDeviceId: status.target?.deviceId, backend: status.backend, body: {
        endpoint: mediaType === null ? "file" : "image",
        payload: {
          sessionId,
          ...mediaType === null ? {} : { mediaType },
          data: btoa(binary),
          ...url.searchParams.has("name") ? { name: url.searchParams.get("name") } : {}
        }
      } }, signal);
      return new Response(JSON.stringify(result.json), { status: result.status, headers: { "content-type": "application/json" } });
    };
  }

  // packages/plugin/src/client/control-result.ts
  var ControlRouteUnavailableError = class extends Error {
    constructor(message) {
      super(message), this.name = "ControlRouteUnavailableError";
    }
  };
  function unwrapControlResult(result, fallbackMessage) {
    if (!result.ok) {
      let remoteCode = result.error?.details?.remoteCode;
      throw Object.assign(new Error(result.error?.message ?? fallbackMessage), {
        code: typeof remoteCode == "string" ? remoteCode : result.error?.code,
        details: result.error?.details
      });
    }
    return result.value;
  }
  function isNonRetryableControlError(reason) {
    if (typeof reason != "object" || reason === null || !("details" in reason)) return !1;
    let details = reason.details;
    return typeof details == "object" && details !== null && details.retryable === !1;
  }
  function classifyIamForwardFailure(reason) {
    let code = reason instanceof Error && "code" in reason && typeof reason.code == "string" ? reason.code : reason instanceof ControlRouteUnavailableError ? "CONTROL_ROUTE_UNAVAILABLE" : "UNKNOWN", retryable = !isNonRetryableControlError(reason);
    return { code, retryable, replaySnapshot: retryable };
  }
  function coalesceControlReads() {
    let inFlight = /* @__PURE__ */ new Map();
    return (key, run) => {
      if (key === void 0)
        return inFlight.clear(), run().finally(() => inFlight.clear());
      let existing = inFlight.get(key);
      if (existing !== void 0) return existing;
      let request = run();
      inFlight.set(key, request);
      let clear = () => {
        inFlight.get(key) === request && inFlight.delete(key);
      };
      return request.then(clear, clear), request;
    };
  }

  // packages/plugin/src/client/codex-command-locale.ts
  function followCodexLocale(locale, status, send) {
    let applied, sending = !1, disposed = !1, current = () => status.getSnapshot()?.backend === "codex" ? locale.getLocale().active : void 0, sync = () => {
      if (disposed || sending) return;
      let language = current();
      if (!language) {
        applied = void 0;
        return;
      }
      language !== applied && (sending = !0, send(language).then(() => {
        applied = language;
      }, () => {
        applied = void 0;
      }).finally(() => {
        sending = !1, !disposed && current() !== language && sync();
      }));
    }, offStatus = status.subscribe(sync), offLocale = locale.subscribe?.(sync);
    return sync(), () => {
      disposed = !0, offLocale?.(), offStatus();
    };
  }

  // packages/plugin/src/typert-gateway-contract.ts
  var LOCAL_ONLY_NAMESPACES = /* @__PURE__ */ new Set(["dynamicCordisRunner"]);

  // packages/plugin/src/remote-rpc-allowlist.ts
  var RESERVED_REMOTE_RPC_NAMESPACES = /* @__PURE__ */ new Set([
    ...Array.from(LOCAL_ONLY_NAMESPACES, (name) => name.toLowerCase()),
    "$events",
    "account",
    "acp",
    "actioncards",
    "agent",
    "agentbackends",
    "agentpresets",
    "agentteams",
    "appcast",
    "approval",
    "approvals",
    "browser",
    "claudecodemods",
    "codex",
    "commandfeedback",
    "commands",
    "computer",
    "computeruse",
    "configeditor",
    "connectoraccounts",
    "connectors",
    "cordis",
    "cottranslation",
    "credentials",
    "cuaaccess",
    "deepseekaccount",
    "desktop",
    "desktopfiles",
    "devicehub",
    "directorypicker",
    "ds-harness-remote",
    "ds-remote",
    "dsbot",
    "dsh-remote",
    "dynamiccordis",
    "exechostoption",
    "filepicker",
    "filereferences",
    "files",
    "filesystem",
    "fileuploads",
    "fs",
    "gateway",
    "goals",
    "harness",
    "hive",
    "host",
    "job",
    "llm",
    "loopback",
    "mcpmanager",
    "messagefeedback",
    "models",
    "native",
    "officekit",
    "officetopdf",
    "permission",
    "permissionpresets",
    "permissions",
    "plugin",
    "plugininventory",
    "pluginmanager",
    "pluginmarket",
    "pluginrecommendations",
    "pluginregistryprobe",
    "plugins",
    "process",
    "productanalytics",
    "remote",
    "remoteaccess",
    "remotedesktop",
    "remoteimages",
    "remoteuploads",
    "schedule",
    "session",
    "sessionautoresume",
    "sessionfeedback",
    "sessionreferenceresolver",
    "sessionreferences",
    "sessionstatus",
    "settings",
    "shell",
    "skills",
    "speech",
    "subagent",
    "subagents",
    "subprocess",
    "terminal",
    "toolresults",
    "transfer",
    "userapproval",
    "userquestions",
    "web",
    "webserver",
    "workspace",
    "workspacefiles",
    "worktreeui"
  ]);

  // packages/plugin/src/plugin-http-policy.ts
  var BOT_ENDPOINT = "fetch POST /api/bot", marketReads = /* @__PURE__ */ new Set(["/dsh-market/api/v1/capabilities", "/dsh-market/api/v1/updates/summary"]), forbidden = /^(?:auth|connect|login|logout|token|secret|secrets|password|keychain|credential|install|uninstall|update|upgrade|restart|rollback|restore|backup|exec|execute|upload|download|write|delete|remove|admin|control|proxy|constructor|prototype)$/i;
  var staticPathPattern = /^\/(?:assets|static|node_modules)\//, staticFilePattern = /\.(?:js|css|html|map|svg|woff2?|png|jpg|ico)$/i;
  function isLocalOnlyBypassPath(path, method = "GET", controlPrefix = "/ds-harness-remote") {
    return path === controlPrefix || path.startsWith(`${controlPrefix}/`) || path === "/__remote" || path.startsWith("/__remote/") || path === "/connect" ? !0 : method !== "GET" && method !== "HEAD" || path.startsWith("/api/") ? !1 : path === "/" || staticPathPattern.test(path) || staticFilePattern.test(path);
  }
  function validHttpEndpoint(key) {
    if (key === BOT_ENDPOINT) return !0;
    if (key.length > 256 || !/^(fetch|web) (GET|POST) (?:\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}){2,12}$/.test(key)) return !1;
    let [kind, method, path] = key.split(" ");
    if (kind === "fetch" ? !path.startsWith("/api/") : path.startsWith("/api/")) return !1;
    if (path.startsWith("/dsh-market/")) return method === "GET" && marketReads.has(path);
    let segments = path.slice(1).split("/");
    (segments[0] === "api" || segments[0] === "plugin") && segments.shift();
    let ns = segments[0].toLowerCase();
    return ns !== "bot" && ns !== "git-worktree" && ns !== "api" && ns !== "dsh-market" && !RESERVED_REMOTE_RPC_NAMESPACES.has(ns) && !segments.some((part) => forbidden.test(part));
  }

  // packages/plugin/src/plugin-route-client.ts
  var PluginRouteFailure = class extends Error {
    constructor(code, message, details = {}) {
      super(message);
      this.code = code;
      this.details = details;
    }
  }, KNOWN_ERROR_NAMES = /* @__PURE__ */ new Set([
    "TimeoutError",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "Error",
    "AbortError",
    "DOMException"
  ]);
  function sanitizeErrorName(error) {
    if (typeof error == "object" && error !== null && "name" in error) {
      let name = error.name;
      if (typeof name == "string" && KNOWN_ERROR_NAMES.has(name)) return name;
    }
    return "Error";
  }
  function isTimeoutError(error) {
    for (let current = error, depth = 0; current != null && depth < 4; depth++) {
      if (typeof current != "object") return !1;
      let candidate = current;
      if (candidate.name === "TimeoutError" || candidate.code === "UND_ERR_CONNECT_TIMEOUT" || candidate.code === "ETIMEDOUT") return !0;
      current = candidate.cause;
    }
    return !1;
  }
  function isAbortFailure(error, signal) {
    return signal?.aborted === !0 ? !0 : typeof error == "object" && error !== null && error.name === "AbortError";
  }
  var MAX_KNOWN_ROUTES = 512;
  function isBuiltInResolution(value) {
    return isRecord(value) && value.kind === "builtin";
  }
  function createPluginRouteFetch(original, baseUrl, options = {}) {
    let routeUrl = new URL("api/bot", baseUrl), root = new URL(".", baseUrl), knownRoutes = /* @__PURE__ */ new Set(), knownRoutesSaturated = !1, nextRpcId = 0, control = async (method, payload, signal) => {
      let rpcId = `plugin-route-${++nextRpcId}`, response;
      try {
        response = await original(new URL(`${CONTROL_RPC_PREFIX.slice(1)}/${method}`, baseUrl), {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "client-request", rpcId, method, payload }),
          signal
        });
      } catch (error) {
        throw isAbortFailure(error, signal) || isTimeoutError(error) ? error : new PluginRouteFailure("remote-plugin/control-unavailable", "The local Remote control request failed. Reload the Remote plugin.", {
          stage: "transport",
          method,
          errorName: sanitizeErrorName(error)
        });
      }
      if (!response.ok)
        throw new PluginRouteFailure("remote-plugin/control-unavailable", `The local Remote control request failed (HTTP ${response.status}). Reload the Remote plugin.`, {
          stage: "transport",
          method,
          httpStatus: response.status
        });
      let envelope = await response.json();
      if (!isRecord(envelope) || envelope.type !== "server-response" || envelope.rpcId !== rpcId || !isRecord(envelope.result))
        throw new PluginRouteFailure("remote-plugin/control-invalid", "The local Remote control response is invalid. Reload the Remote plugin.");
      if (envelope.result.ok !== !0) {
        let error = isRecord(envelope.result.error) ? envelope.result.error : void 0, code = (isRecord(error?.details) ? error.details : void 0)?.remoteCode ?? error?.code;
        throw code === "FEATURE_NOT_SUPPORTED" || code === "METHOD_NOT_FOUND" ? new PluginRouteFailure("remote-plugin/host-unsupported", "The selected Host does not support plugin route forwarding. Update and reload Remote on the Host, then reconnect.") : code === "REMOTE_NOT_CONNECTED" || code === "TRANSPORT_CLOSED" ? new PluginRouteFailure("remote-plugin/disconnected", "The Remote Host is disconnected. Reconnect to load DS Bot.") : code === "INVALID_MESSAGE" ? new PluginRouteFailure("remote-plugin/operation-not-allowed", "This DS Bot operation is not allowed over Remote. Use the Host locally.") : new PluginRouteFailure("remote-plugin/control-rejected", "The Remote plugin route request was rejected by the control channel.");
      }
      return envelope.result.value;
    };
    return async (input, init) => {
      let requestUrl = new URL(input instanceof Request ? input.url : String(input), baseUrl), verb = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(), bot = verb === "POST" && requestUrl.href === routeUrl.href;
      if (!bot && (requestUrl.protocol !== root.protocol || requestUrl.host !== root.host || requestUrl.username || requestUrl.password || !requestUrl.pathname.startsWith(root.pathname)))
        return original(input, init);
      let path = "/" + requestUrl.pathname.slice(root.pathname.length);
      if (!bot && isLocalOnlyBypassPath(path, verb, CONTROL_RPC_PREFIX)) return original(input, init);
      let key = `${path.startsWith("/api/") ? "fetch" : "web"} ${verb} ${path}`, lifetime = (init?.signal !== void 0 ? init.signal ?? void 0 : input instanceof Request ? input.signal : void 0) ?? AbortSignal.timeout(45e3);
      try {
        if (lifetime.throwIfAborted(), options.isLanWeb && await options.isLanWeb(lifetime)) return original(input, init);
        let packageName, forwardable = !1;
        if (!bot) {
          let resolved = await control("plugin.route.resolve", { key }, lifetime);
          if (isBuiltInResolution(resolved)) return original(input, init);
          if (resolved === null) {
            if (!knownRoutes.has(key) && !knownRoutesSaturated) return original(input, init);
          } else typeof resolved == "string" && (knownRoutes.has(key) || (knownRoutes.size < MAX_KNOWN_ROUTES ? knownRoutes.add(key) : knownRoutesSaturated = !0), resolved.length > 0 && key !== BOT_ENDPOINT && validHttpEndpoint(key) && (packageName = resolved, forwardable = !0));
        }
        let status, probeTimeout = AbortSignal.timeout(1e4), probeSignal = AbortSignal.any([lifetime, probeTimeout]);
        try {
          status = await control("status", {}, probeSignal);
        } catch (error) {
          throw error instanceof PluginRouteFailure ? error : (lifetime.throwIfAborted(), probeTimeout.aborted ? new PluginRouteFailure("remote-plugin/control-timeout", "The local Remote control probe timed out. Reload the Remote plugin.", {
            stage: "status",
            timeoutMs: 1e4,
            errorName: sanitizeErrorName(error)
          }) : isTimeoutError(error) ? new PluginRouteFailure("remote-plugin/control-timeout", "The local Remote control request timed out. Reload the Remote plugin.", {
            stage: "transport",
            method: "status",
            errorName: sanitizeErrorName(error)
          }) : error);
        }
        if (lifetime.throwIfAborted(), !isRecord(status)) throw new PluginRouteFailure("remote-plugin/authority-unavailable", "The Remote plugin route authority is unavailable.");
        if (status.mode === "local") return original(input, init);
        if (status.mode !== "remote") throw new PluginRouteFailure("remote-plugin/authority-unavailable", "The Remote plugin route authority is unavailable.");
        if (!bot && !forwardable) return new Response(null, { status: 403 });
        if (status.connected !== !0) throw new PluginRouteFailure("remote-plugin/disconnected", "The Remote Host is disconnected. Reconnect to load DS Bot.");
        if (!isRecord(status.remoteFeatures) || status.remoteFeatures.pluginRoute !== !0) throw new PluginRouteFailure("remote-plugin/host-unsupported", "The selected Host does not support plugin route forwarding. Update and reload Remote on the Host, then reconnect.");
        if (status.backend !== void 0 && status.backend !== "harness") throw new PluginRouteFailure("remote-plugin/backend-unsupported", "DS Bot requires the Remote Harness catalog. Select a Harness workspace on this Host.");
        if (!bot && (requestUrl.search || requestUrl.hash || typeof status.connectedTargetDeviceId != "string"))
          return new Response(null, { status: 400 });
        let request = input instanceof Request ? new Request(input, init) : new Request(requestUrl, init), body = verb === "GET" ? {} : await request.clone().json().catch((error) => {
          throw new PluginRouteFailure("remote-plugin/route-request-invalid", "The plugin route body must be a JSON object.", {
            stage: "request-body",
            errorName: sanitizeErrorName(error)
          });
        });
        if (!isRecord(body))
          throw new PluginRouteFailure("remote-plugin/route-request-invalid", "The plugin route body must be a JSON object.", { stage: "request-body" });
        let result = await control("plugin.route", bot ? { route: "api/bot", body } : {
          route: "plugin.http",
          targetDeviceId: status.connectedTargetDeviceId,
          body: { packageName, endpoint: key, ...verb === "POST" ? { payload: body } : {} }
        }, lifetime);
        if (!isRecord(result) || !Number.isInteger(result.status) || result.status < 200 || result.status > 599)
          throw new PluginRouteFailure("remote-plugin/route-response-invalid", "The plugin route response is invalid.", { stage: "response-structure" });
        let statusCode = result.status;
        if (!bot)
          return new Response([204, 205, 304].includes(statusCode) ? null : JSON.stringify(result.json ?? null), {
            status: statusCode,
            headers: { "content-type": "application/json", "cache-control": "no-store" }
          });
        if (statusCode === 404 && body.endpoint === "state")
          return new Response(JSON.stringify({ ok: !0, value: { bots: [], rooms: [], agents: [] } }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        if (statusCode === 404) throw new PluginRouteFailure("remote-plugin/bot-not-loaded", "The Host has no DS Bot route. Enable ds-bot in the same DSH instance/profile as the connected Host.");
        if (statusCode === 503) throw new PluginRouteFailure("remote-plugin/host-carrier-unavailable", "The Host plugin route carrier is unavailable. Update and reload Remote on the Host.");
        if (statusCode >= 200 && statusCode < 300 && options.beforeResponse !== void 0)
          try {
            await waitWithSignal(options.beforeResponse(status, body, result.json, lifetime), lifetime);
          } catch {
            throw lifetime.throwIfAborted(), new PluginRouteFailure("remote-plugin/catalog-unavailable", "The Remote Harness Session catalog is not ready. Reconnect before loading DS Bot.");
          }
        return lifetime.throwIfAborted(), new Response([204, 205, 304].includes(statusCode) ? null : JSON.stringify(result.json ?? null), {
          status: statusCode,
          headers: { "content-type": "application/json" }
        });
      } catch (error) {
        if (lifetime.throwIfAborted(), !bot) return new Response(null, { status: 403 });
        let failure = error instanceof PluginRouteFailure ? error : isTimeoutError(error) ? new PluginRouteFailure("remote-plugin/control-timeout", "The Remote plugin route request timed out. Reload the Remote plugin.", {
          stage: "route",
          errorName: sanitizeErrorName(error)
        }) : new PluginRouteFailure("remote-plugin/unavailable", "The Remote plugin route is unavailable.", {
          errorName: sanitizeErrorName(error)
        });
        return new Response(JSON.stringify({
          ok: !1,
          error: {
            code: failure.code,
            message: failure.message,
            details: failure.details
          }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    };
  }
  function createPluginRouteCatalogGuard(readSessions) {
    return async (_status, body, json, signal) => {
      if (!isRecord(json) || json.ok !== !0 || !isRecord(json.value)) return;
      let required = botSessionIds(body.endpoint, json.value);
      if (required.size === 0) return;
      let sessions = await readSessions(), containsSessions = () => {
        let snapshot = sessions.list.getSnapshot();
        if (snapshot.phase !== "ready") return !1;
        if (snapshot.ids.length >= 2048) return !0;
        let known = new Set(snapshot.ids);
        return [...required].every((id) => known.has(id));
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal.throwIfAborted(), containsSessions()) return;
        if (sessions.refresh === void 0) break;
        await sessions.refresh();
      }
      if (signal.throwIfAborted(), !containsSessions()) throw new Error("The Remote Session catalog does not contain the published Sessions.");
    };
  }
  function botSessionIds(endpoint, value) {
    let ids = /* @__PURE__ */ new Set(), add = (id) => {
      if (id != null) {
        if (typeof id != "string" || id.length === 0) throw new Error("Invalid Bot Session identity.");
        ids.add(id);
      }
    }, addArray = (input) => {
      if (input !== void 0) {
        if (!Array.isArray(input)) throw new Error("Invalid Bot Session identities.");
        input.forEach(add);
      }
    }, bot = (input) => {
      if (!isRecord(input)) throw new Error("Invalid Bot catalog entry.");
      add(input.id), add(input.sessionId), addArray(input.parts), Array.isArray(input.segments) && input.segments.forEach((segment) => {
        if (!isRecord(segment)) throw new Error("Invalid Bot Session segment.");
        add(segment.sessionId);
      });
    }, room = (input) => {
      if (!isRecord(input)) throw new Error("Invalid Bot room entry.");
      add(input.id), add(input.sessionId), addArray(input.ownParts), addArray(input.parts), isRecord(input.sessions) && Object.values(input.sessions).forEach(add);
    }, agent = (input) => {
      if (!isRecord(input)) throw new Error("Invalid Bot agent entry.");
      addArray(input.sessions);
    }, roster = () => {
      for (let [key, visit] of [["bots", bot], ["rooms", room], ["agents", agent]])
        if (value[key] !== void 0) {
          if (!Array.isArray(value[key])) throw new Error("Invalid Bot roster.");
          value[key].forEach(visit);
        }
    };
    switch (endpoint) {
      case "state":
      case "delete-bot":
      case "delete-room":
      case "set-main":
      case "remove-agent":
      case "goal-draft":
      case "goal-control":
      case "task-note":
      case "task-cancel":
        roster();
        break;
      case "create-bot":
      case "duplicate-bot":
      case "update-bot":
        bot(value);
        break;
      case "create-room":
        room(value);
        break;
      case "update-room":
        room(value.room);
        break;
      case "add-agent":
        agent(value);
        break;
      case "agent-session":
      case "agent-adopt":
        add(value.sessionId);
        break;
      case "set-flags":
        Array.isArray(value.sessions) ? agent(value) : Array.isArray(value.members) ? room(value) : bot(value);
        break;
    }
    return ids;
  }
  function waitWithSignal(pending, signal) {
    return new Promise((resolve, reject) => {
      let onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: !0 }), signal.aborted && onAbort(), pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }
  function isRecord(value) {
    return typeof value == "object" && value !== null && !Array.isArray(value);
  }

  // packages/plugin/src/status-stream.ts
  function parseStatus(data) {
    if (typeof data == "string")
      try {
        let parsed = JSON.parse(data);
        return parsed === null || typeof parsed != "object" ? void 0 : parsed;
      } catch {
        return;
      }
  }
  function createStatusFeed(options) {
    let listeners = /* @__PURE__ */ new Set(), pollIntervalMs = options.pollIntervalMs ?? 1500, openTimeoutMs = options.openTimeoutMs ?? 4e3, createSource = options.createSource ?? ((url) => new EventSource(url)), status, source, openTimer, pollTimer, notify = (listener, next) => {
      try {
        listener(next);
      } catch {
        console.warn("ds-harness-remote: status subscriber failed");
      }
    }, publish = (next) => {
      status = next;
      for (let listener of [...listeners]) notify(listener, next);
    }, teardown = () => {
      openTimer !== void 0 && (clearTimeout(openTimer), openTimer = void 0), pollTimer !== void 0 && (clearInterval(pollTimer), pollTimer = void 0), source?.close(), source = void 0;
    }, poll = () => {
      options.readStatus().then((next) => {
        pollTimer !== void 0 && publish(next);
      }).catch(() => {
      });
    }, fallbackToPolling = (reason) => {
      pollTimer !== void 0 || listeners.size === 0 || (openTimer !== void 0 && (clearTimeout(openTimer), openTimer = void 0), source?.close(), source = void 0, options.onFallback?.(reason), poll(), pollTimer = setInterval(poll, pollIntervalMs));
    }, openStream = () => {
      let opened;
      try {
        opened = createSource(options.url);
      } catch {
        fallbackToPolling("unsupported");
        return;
      }
      source = opened;
      let awaitSnapshot = () => {
        openTimer === void 0 && (openTimer = setTimeout(() => fallbackToPolling("silent"), openTimeoutMs));
      };
      awaitSnapshot(), opened.onmessage = (event) => {
        if (source !== opened) return;
        let next = parseStatus(event.data);
        next !== void 0 && (clearTimeout(openTimer), openTimer = void 0, publish(next));
      }, opened.onerror = () => {
        source === opened && (opened.readyState === 2 ? fallbackToPolling("unavailable") : awaitSnapshot());
      };
    };
    return {
      getSnapshot: () => status,
      subscribe: (listener) => (listeners.add(listener), status !== void 0 && notify(listener, status), listeners.size === 1 && openStream(), () => {
        listeners.delete(listener), listeners.size === 0 && teardown();
      }),
      close: () => {
        listeners.clear(), teardown();
      }
    };
  }

  // packages/plugin/src/client-recovery.ts
  function subscribeRemoteRecovery(feed, reconnect) {
    let previous;
    return feed.subscribe((status) => {
      let recovered = status.mode === "remote" && status.connected === !0 && previous?.mode === "remote" && previous.target?.deviceId === status.target?.deviceId && status.recoveryGeneration !== void 0 && status.recoveryGeneration !== previous.recoveryGeneration;
      previous = status, recovered && reconnect();
    });
  }

  // packages/plugin/src/client/logger.ts
  var PREFIX = "[ds-harness-remote]", DEBUG_STORAGE_KEY = "ds-harness-remote:debug", secretKey = /authorization|cookie|token|secret|password|passphrase|credential|apiKey|private|shared|ciphertext|payload|prompt|source|workspace|output|registrationCode|deviceCode|pairingCode|verificationCode|ticket|relayTicket|sdp|candidate|account|url|path|email|phone/i;
  function readDebugFlag() {
    try {
      if (globalThis.__DS_HARNESS_REMOTE_DEBUG__ === !0) return !0;
    } catch {
    }
    try {
      if (typeof localStorage < "u" && localStorage.getItem(DEBUG_STORAGE_KEY) === "1") return !0;
    } catch {
    }
    try {
      if (typeof location < "u" && new URLSearchParams(location.search).get("dshRemoteDebug") === "1") return !0;
    } catch {
    }
    return !1;
  }
  var debugEnabled = readDebugFlag();
  function redact(value, key = "") {
    return secretKey.test(key) ? "[REDACTED]" : Array.isArray(value) ? value.map((item) => redact(item)) : typeof value != "object" || value === null ? value : Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redact(child, childKey)]));
  }
  function createClientLogger(scope = "client") {
    let write = (level, event, fields) => {
      if (level === "debug" && !debugEnabled) return;
      let line = `${PREFIX} ${scope}: ${event}`, payload = fields === void 0 ? [] : [redact(fields)], consoleFor = level === "debug" ? console.debug : console[level];
      try {
        consoleFor.call(console, line, ...payload);
      } catch {
      }
    };
    return {
      debug: (event, fields) => write("debug", event, fields),
      info: (event, fields) => write("info", event, fields),
      warn: (event, fields) => write("warn", event, fields),
      error: (event, fields) => write("error", event, fields),
      enabled: (level) => level !== "debug" || debugEnabled
    };
  }

  // packages/plugin/src/client/console-diagnostics.ts
  var PATCHED = Symbol.for("ds-harness-remote/websocket-diagnostics");
  function createConsoleDiagnostics(options) {
    let log2 = options.log, page2 = normalizePage(options.page), pollIntervalMs = Math.max(250, options.pollIntervalMs ?? 2e3), firstReadRows = Math.max(0, options.firstReadRows ?? 20), now = options.now ?? (() => Date.now()), readHostLogs = options.readHostLogs, seen = /* @__PURE__ */ new Map(), firstReadPending = !0, pollTimer, polling = !1, failureCount = 0, nextAttemptAt = 0, started = !1, removeWebSocketObserver, lastStatusSignature, remember = (fingerprint) => {
      for (seen.set(fingerprint, !0); seen.size > 2e3; ) {
        let oldest = seen.keys().next().value;
        if (oldest === void 0) break;
        seen.delete(oldest);
      }
    }, printRow = (row) => {
      let fields = { level: row.level.toUpperCase(), line: row.text };
      row.level === "error" ? log2.error("host log", fields) : row.level === "warn" ? log2.warn("host log", fields) : log2.info("host log", fields);
    }, applySnapshot = (snapshot) => {
      if (typeof snapshot != "object" || snapshot === null) return;
      let record = snapshot, rows = readHostLogRows(record.entries);
      if (rows.length === 0 && firstReadPending) {
        firstReadPending = !1, log2.info("following Host diagnostics in the page console", { buffered: 0 });
        return;
      }
      if (firstReadPending) {
        firstReadPending = !1;
        let buffered = typeof record.totalBuffered == "number" ? record.totalBuffered : rows.length, logLevel = typeof record.logLevel == "string" ? sanitizeText(record.logLevel) : void 0;
        log2.info("following Host diagnostics in the page console", {
          buffered,
          ...logLevel === void 0 ? {} : { logLevel }
        });
        for (let row of firstReadRows === 0 ? [] : rows.slice(-firstReadRows)) printRow(row);
        for (let row of rows) remember(row.fingerprint);
        return;
      }
      let printed = 0, dropped = 0;
      for (let row of rows)
        if (!seen.has(row.fingerprint)) {
          if (remember(row.fingerprint), printed >= 50) {
            dropped += 1;
            continue;
          }
          printed += 1, printRow(row);
        }
      dropped > 0 && log2.warn("Host diagnostics dropped from the page console", { dropped });
    }, poll = async () => {
      if (!(readHostLogs === void 0 || polling) && !(now() < nextAttemptAt)) {
        polling = !0;
        try {
          let snapshot = await readHostLogs();
          applySnapshot(snapshot), failureCount = 0, nextAttemptAt = 0;
        } catch (error) {
          failureCount += 1;
          let backoffMs = Math.min(3e4, pollIntervalMs * 2 ** Math.min(failureCount - 1, 4));
          nextAttemptAt = now() + backoffMs, failureCount === 1 ? log2.debug("Host diagnostics read failed; retrying", { code: errorCode(error), retryInMs: backoffMs }) : failureCount % 5 === 0 && log2.warn("Host diagnostics unavailable in the page console; retrying", {
            attempts: failureCount,
            retryInMs: backoffMs,
            code: errorCode(error)
          });
        } finally {
          polling = !1;
        }
      }
    };
    return { start: () => {
      if (started) return () => {
      };
      started = !0, removeWebSocketObserver = installWebSocketDiagnostics(log2, page2, now);
      let onOnline = () => {
        log2.info("page network online");
      }, onOffline = () => {
        log2.warn("page network offline");
      };
      try {
        page2.addEventListener?.("online", onOnline), page2.addEventListener?.("offline", onOffline);
      } catch {
      }
      return readHostLogs !== void 0 && (pollTimer = setInterval(() => {
        poll();
      }, pollIntervalMs), poll()), log2.info("page console diagnostics active", {
        pageWebSocket: removeWebSocketObserver !== void 0,
        hostLogMirror: readHostLogs !== void 0
      }), () => {
        pollTimer !== void 0 && (clearInterval(pollTimer), pollTimer = void 0);
        try {
          page2.removeEventListener?.("online", onOnline), page2.removeEventListener?.("offline", onOffline);
        } catch {
        }
        removeWebSocketObserver?.(), removeWebSocketObserver = void 0, started = !1;
      };
    }, observeStatus: (status) => {
      if (status === void 0 || typeof status != "object") return;
      let rtc = status.network?.webRtc, hostError = status.host?.error === void 0 ? void 0 : sanitizeText(status.host.error), startupError = status.startupError?.code === void 0 ? void 0 : sanitizeText(status.startupError.code), target = status.target?.deviceId === void 0 ? void 0 : shortId(status.target.deviceId), fields = {
        mode: status.mode,
        connected: status.connected === !0,
        available: status.available,
        transport: status.transport,
        controlChannelState: status.network?.controlChannelState,
        phase: status.connectionProgress?.phase,
        rtcMode: rtc?.mode,
        rtcConnectionState: rtc?.connectionState,
        hostOnline: status.host?.online,
        hostReconnecting: status.host?.reconnecting,
        ...hostError === void 0 ? {} : { hostError },
        ...startupError === void 0 ? {} : { startupError },
        ...target === void 0 ? {} : { target }
      }, signature = JSON.stringify(fields);
      if (signature === lastStatusSignature) return;
      let first = lastStatusSignature === void 0;
      lastStatusSignature = signature;
      let event = first ? "remote status observed" : "remote status changed";
      hostError !== void 0 || startupError !== void 0 ? log2.warn(event, fields) : log2.info(event, fields);
    } };
  }
  function installWebSocketDiagnostics(log2, page2, now = () => Date.now()) {
    let target = normalizePage(page2), Original = target.WebSocket;
    if (typeof Original != "function") {
      log2.debug("page WebSocket unavailable; connection lifecycle logging skipped");
      return;
    }
    if (Original[PATCHED] === !0) return;
    let OriginalConstructor = Original, attempts = /* @__PURE__ */ new Map(), observe = (socket) => {
      let url = socket.url;
      if (typeof url != "string") return;
      let described = describeWebSocketUrl(url);
      if (described === void 0) return;
      let attempt = (attempts.get(described.origin) ?? 0) + 1;
      attempts.set(described.origin, attempt);
      let startedAt = now(), openedAt, listen = (type, listener) => {
        try {
          socket.addEventListener?.(type, listener);
        } catch {
        }
      };
      attempt === 1 ? log2.debug("websocket connecting", { ...described, attempt }) : log2.info("websocket reconnect attempt", { ...described, attempt }), listen("open", () => {
        openedAt = now(), log2.info("websocket open", { ...described, attempt, connectMs: openedAt - startedAt });
      }), listen("error", () => {
        log2.warn("websocket error", { ...described, attempt, elapsedMs: now() - startedAt });
      }), listen("close", (event) => {
        let detail = typeof event == "object" && event !== null ? event : {}, code = typeof detail.code == "number" && Number.isInteger(detail.code) ? detail.code : void 0, reason = typeof detail.reason == "string" && detail.reason.length > 0 ? sanitizeText(detail.reason) : void 0, fields = {
          ...described,
          attempt,
          wasOpen: openedAt !== void 0,
          ...code === void 0 ? {} : { code },
          ...reason === void 0 ? {} : { reason },
          elapsedMs: now() - startedAt
        };
        code === void 0 || code === 1e3 || code === 1001 || code === 1005 ? log2.info("websocket closed", fields) : log2.warn("websocket closed", fields);
      });
    };
    class DiagnosticWebSocket extends OriginalConstructor {
      constructor(...args) {
        super(...args);
        try {
          observe(this);
        } catch {
        }
      }
    }
    try {
      Object.defineProperty(DiagnosticWebSocket, "name", { value: "WebSocket", configurable: !0 }), Object.defineProperty(DiagnosticWebSocket, PATCHED, { value: !0 });
    } catch {
    }
    try {
      target.WebSocket = DiagnosticWebSocket;
    } catch {
      log2.warn("page WebSocket is read-only; connection lifecycle logging skipped");
      return;
    }
    return () => {
      target.WebSocket === DiagnosticWebSocket && (target.WebSocket = Original);
    };
  }
  function normalizePage(value) {
    return typeof value == "object" && value !== null ? value : {};
  }
  function describeWebSocketUrl(raw) {
    try {
      let url = new URL(raw);
      return url.protocol !== "ws:" && url.protocol !== "wss:" ? void 0 : { origin: url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin, route: sanitizeText(url.pathname) };
    } catch {
      return;
    }
  }
  function readHostLogRows(value) {
    if (!Array.isArray(value)) return [];
    let rows = [];
    for (let raw of value.slice(-100)) {
      if (typeof raw != "object" || raw === null) continue;
      let record = raw;
      if (typeof record.line != "string" || record.line.length === 0) continue;
      let level = record.level === "debug" || record.level === "warn" || record.level === "error" ? record.level : "info", timestamp = typeof record.timestamp == "string" ? record.timestamp : "";
      rows.push({
        level,
        text: truncate(record.line.replace(/[\r\n]+/g, " ").trimEnd(), 2e3),
        // `seq` restarts with the Host process, so the timestamp and text pair the
        // dedupe key instead; it survives restarts and log rotation.
        fingerprint: `${timestamp}\0${record.line}`
      });
    }
    return rows;
  }
  function sanitizeText(value) {
    return truncate(value.replace(/[\r\n\t]+/g, " ").trim(), 160);
  }
  function truncate(value, max) {
    return value.length <= max ? value : `${value.slice(0, max)}\u2026`;
  }
  function shortId(value) {
    return value.length <= 12 ? value : `${value.slice(0, 8)}\u2026`;
  }
  function errorCode(error) {
    if (typeof error == "object" && error !== null) {
      let code = error.code;
      if (typeof code == "string" && code.length > 0 && code.length <= 64) return code;
    }
    return "UNKNOWN";
  }

  // packages/plugin/src/client/lan-web.ts
  var IP_HOST = /^(?:[\d.]+|\[[0-9a-f:]+\])$/i;
  function resolveLanStatusUrl(location2) {
    if (location2 === void 0) return;
    let protocol, hostname, origin, search, rawHref = typeof location2 == "string" ? location2 : location2.href;
    if (typeof rawHref == "string" && rawHref.length > 0)
      try {
        let page2 = new URL(rawHref);
        protocol = page2.protocol, hostname = page2.hostname, origin = page2.origin, search = page2.search;
      } catch {
        return;
      }
    else if (typeof location2 == "object" && location2 !== null)
      protocol = location2.protocol, hostname = location2.hostname, origin = location2.origin, search = location2.search;
    else
      return;
    if (!(protocol !== "http:" || typeof hostname != "string" || !IP_HOST.test(hostname)) && !((hostname.startsWith("127.") || hostname === "[::1]") && !globalThis.performance?.getEntriesByType?.("navigation")[0]?.serverTiming?.some((metric) => metric.name === "dsh-lan")) && !(typeof search == "string" && new URLSearchParams(search).get("dshDesktop") === "1") && !(typeof origin != "string" || origin.length === 0))
      try {
        return new URL("/__remote/lan-status", origin);
      } catch {
        return;
      }
  }
  function createLanWebProbe(original, location2, options = {}) {
    if (options.desktop === !0) return;
    let statusUrl = resolveLanStatusUrl(location2);
    if (statusUrl === void 0) return;
    let verified, pending;
    return async (signal) => {
      if (signal.throwIfAborted(), verified !== void 0) return verified;
      pending ??= original(statusUrl, {
        credentials: "same-origin",
        signal: AbortSignal.timeout(1e4)
      }).then((response) => (response.body?.cancel().catch(() => {
      }), response.status === 204 && response.headers.get("x-dsh-web-lan") === "1" ? verified = !0 : (response.status === 404 || response.status === 405 || response.status >= 200 && response.status < 300) && (verified = !1), verified ?? !1)).catch(() => !1).finally(() => {
        pending = void 0;
      });
      let probe = pending;
      return new Promise((resolve, reject) => {
        let onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: !0 }), signal.aborted && onAbort(), probe.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });
    };
  }

  // packages/plugin/src/dsh-web-page.ts
  var hostcPageCookie = "__Host-dsh-remote-hostc-page=1";

  // packages/plugin/src/client.ts
  var clientModuleId = "ds-harness-remote", controlRouteBackoffStepsMs = [1e3, 2e3, 5e3, 1e4, 3e4], tokenSyncIntervalMs = 5e3, log = createClientLogger("client"), isHostcTunnel = (() => {
    try {
      return pageDocument.cookie.split(";").some((cookie) => cookie.trim() === hostcPageCookie);
    } catch {
      return !1;
    }
  })(), originalPluginFetch = page.fetch, lanOrigin = page.location?.protocol === "http:" && /^(?:[\d.]+|\[[0-9a-f:]+\])$/i.test(page.location.hostname), desktopWindow = page, isDesktopShell = desktopWindow.__TAURI_INTERNALS__ !== void 0 || desktopWindow.__TAURI__ !== void 0 || desktopWindow.dshDesktop !== void 0 || typeof pageDocument < "u" && typeof pageDocument.documentElement?.hasAttribute == "function" && pageDocument.documentElement.hasAttribute("data-windows-titlebar"), readyPluginSessions, pluginSessions = new Promise((resolve) => {
    readyPluginSessions = resolve;
  }), pluginRouteFetch = !isHostcTunnel && typeof originalPluginFetch == "function" && typeof pageDocument < "u" ? createPluginRouteFetch(originalPluginFetch.bind(page), pageDocument.baseURI, {
    beforeResponse: createPluginRouteCatalogGuard(() => pluginSessions),
    isLanWeb: createLanWebProbe(originalPluginFetch.bind(page), page.location, { desktop: isDesktopShell })
  }) : void 0;
  pluginRouteFetch !== void 0 && (page.fetch = pluginRouteFetch);
  function controlRouteUnavailableStatus() {
    return {
      mode: "local",
      available: !1,
      controlUnavailable: !0,
      connected: !1,
      transport: "Disconnected",
      remoteFeatures: { commandList: !1, terminal: !1, codex: !1, pluginRoute: !1, cursor: !1, antigravity: !1, pi: !1, opencode: !1 },
      hostAuthorizationAvailable: !1
    };
  }
  page.__ModuleLoader__.load({
    id: clientModuleId,
    factory: (require2) => {
      let module = { exports: {} }, inject = ["connection", "sessions"];
      function apply(ctx) {
        if (page.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__) return;
        page.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = !0, log.info("client activated", { hostcTunnel: isHostcTunnel, lanOrigin, debug: log.enabled("debug") }), readyPluginSessions(ctx.sessions), ctx.effect(() => () => {
          page.__DS_HARNESS_REMOTE_CLIENT_ACTIVE__ = !1;
        }, "ds-harness-remote: client singleton"), ctx.effect(() => () => {
          pluginRouteFetch !== void 0 && page.fetch === pluginRouteFetch && (page.fetch = originalPluginFetch);
        }, "ds-harness-remote: plugin route fetch");
        let controlRouteRetryAfter = 0, controlRouteBackoffIndex = 0, shareControlRead = coalesceControlReads(), sharedControlReadKey = (endpoint, payload) => {
          if (!(endpoint !== "status" && endpoint !== "settings.get")) {
            if (payload === void 0) return endpoint;
            if (!(typeof payload != "object" || payload === null || Array.isArray(payload)))
              return Object.keys(payload).length === 0 ? endpoint : void 0;
          }
        }, control = (endpoint, payload = {}) => shareControlRead(sharedControlReadKey(endpoint, payload), async () => {
          if (endpoint === "status" && (isHostcTunnel || Date.now() < controlRouteRetryAfter))
            return controlRouteUnavailableStatus();
          let result;
          try {
            result = await ctx.connection.rpc.call(CONTROL_RPC_PREFIX, endpoint, payload), controlRouteRetryAfter = 0, controlRouteBackoffIndex = 0;
          } catch (reason) {
            if (!isMissingControlRoute(reason)) throw reason;
            let delayMs = controlRouteBackoffStepsMs[Math.min(controlRouteBackoffIndex, controlRouteBackoffStepsMs.length - 1)];
            if (controlRouteBackoffIndex += 1, controlRouteRetryAfter = Date.now() + delayMs, endpoint === "status") return controlRouteUnavailableStatus();
            throw new ControlRouteUnavailableError("Remote control is unavailable.");
          }
          return unwrapControlResult(result, "The Remote request failed.");
        }), statusFeed = isHostcTunnel ? { getSnapshot: () => {
        }, subscribe: () => () => {
        }, close: () => {
        } } : createStatusFeed({
          url: STATUS_STREAM_PATH.slice(1),
          readStatus: () => control("status"),
          onFallback: (reason) => {
            log.warn("status event stream unavailable; polling status instead", {
              reason
            });
          }
        }), hostLocale = ctx.get("locale");
        !isHostcTunnel && hostLocale && ctx.effect(
          () => followCodexLocale(hostLocale, statusFeed, (locale) => control("codex.commands.locale", { locale })),
          "ds-harness-remote: Codex command language"
        ), ctx.inject(["fileUpload"], (uploadContext) => {
          let service = uploadContext.get("fileUpload");
          service === void 0 || isHostcTunnel || typeof originalPluginFetch != "function" || uploadContext.effect(
            () => installRemoteUploadCarrier(service, statusFeed, originalPluginFetch.bind(page), pageDocument.baseURI),
            "ds-harness-remote: attachment upload carrier"
          );
        }), ctx.effect(() => () => statusFeed.close(), "ds-harness-remote: status stream"), ctx.effect(() => subscribeRemoteRecovery(statusFeed, () => {
          log.warn("page carrier recovered; reconnecting the Harness stream"), ctx.connection.reconnect?.();
        }), "ds-harness-remote: carrier recovery");
        let diagnostics = createConsoleDiagnostics({
          log,
          page,
          readHostLogs: isHostcTunnel ? void 0 : async () => unwrapControlResult(
            await ctx.connection.rpc.call(CONTROL_RPC_PREFIX, "settings.logs.get", { filter: "all", limit: 100 }),
            "The Remote log request failed."
          )
        });
        ctx.effect(() => diagnostics.start(), "ds-harness-remote: console diagnostics"), ctx.effect(() => statusFeed.subscribe((status) => diagnostics.observeStatus(status)), "ds-harness-remote: console status diagnostics");
        let syncTokens;
        ctx.inject(["sdkworkTokenManager"], (tokenCtx) => {
          let manager = tokenCtx.get("sdkworkTokenManager");
          if (manager === void 0) {
            log.warn("sdkworkTokenManager unavailable; device registration waits");
            return;
          }
          log.info("sdkworkTokenManager available");
          let lastKey = "\0", pushing = !1, pendingSync = !1, readScope = () => {
            try {
              let profile = ctx.get("iam")?.profileSnapshot?.();
              if (profile === void 0) return "";
              let tenant = typeof profile.tenantId == "string" ? profile.tenantId.trim() : "", organization = typeof profile.organizationId == "string" ? profile.organizationId.trim() : "", account = typeof profile.accountId == "string" ? profile.accountId.trim() : "";
              return tenant.length === 0 && organization.length === 0 && account.length === 0 ? "" : `${tenant}|${organization.length > 0 ? organization : "0"}|${account}`;
            } catch {
              return "";
            }
          }, sync = async () => {
            if (pushing) {
              pendingSync = !0;
              return;
            }
            pushing = !0;
            try {
              do {
                pendingSync = !1;
                let authToken = manager.getAuthToken?.()?.trim() ?? "", accessToken = manager.getAccessToken?.()?.trim() ?? "", scope = authToken.length > 0 && accessToken.length > 0 ? readScope() : "", key = `${authToken}
${accessToken}
${scope}`;
                if (key !== lastKey) {
                  lastKey = key;
                  try {
                    let tokens = authToken.length > 0 && accessToken.length > 0 ? { authToken, accessToken, ...scope.length > 0 ? { scope } : {} } : void 0;
                    log.info("IAM session forwarding", {
                      authenticated: tokens !== void 0,
                      hasAuth: authToken.length > 0,
                      hasAccess: accessToken.length > 0,
                      hasScope: scope.length > 0
                    }), await control("account.tokens.set", tokens ?? { clear: !0 }), log.info("IAM session forwarded", { authenticated: tokens !== void 0 });
                  } catch (reason) {
                    let policy = classifyIamForwardFailure(reason);
                    policy.replaySnapshot ? (lastKey = "\0", log.warn("IAM session forward failed; retrying", {
                      code: policy.code,
                      retryable: !0,
                      retryInMs: tokenSyncIntervalMs
                    })) : log.warn("IAM session forward rejected", { code: policy.code, retryable: !1 });
                  }
                }
              } while (pendingSync);
            } finally {
              pushing = !1;
            }
          }, requestSync = () => {
            sync();
          };
          syncTokens = requestSync, sync();
          let timer = setInterval(requestSync, tokenSyncIntervalMs);
          tokenCtx.effect(() => () => {
            syncTokens === requestSync && (syncTokens = void 0), clearInterval(timer);
          }, "ds-harness-remote: SDKWork IAM session sync");
        }), ctx.inject(["iam"], (iamCtx) => {
          let iam = iamCtx.get("iam"), onAuthToken = iam?.onAuthToken?.bind(iam);
          onAuthToken !== void 0 && iamCtx.effect(() => onAuthToken(() => {
            syncTokens?.();
          }), "ds-harness-remote: IAM session events");
        });
      }
      return module.exports.apply = apply, module.exports.inject = inject, module.exports;
    }
  });
  function isMissingControlRoute(reason) {
    return reason instanceof Error && reason.message.startsWith(`transport failure for ${CONTROL_RPC_PREFIX}/`) && (reason.message.endsWith(": HTTP 404") || reason.message.endsWith(": HTTP 405"));
  }
})();
})();
