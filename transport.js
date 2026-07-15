/* Braincrumbs mobile satellite — the phone's transport.
 *
 * Loaded BEFORE the navigator page's own script (satellite/build.js injects
 * the tag), this file replaces window.fetch for the four /api/ paths with
 * on-device implementations backed by OPFS, so navigator/index.html runs
 * UNCHANGED — same bytes as the desktop serves. The response objects mimic
 * exactly what the page reads off a fetch Response: ok, status, json().
 *
 * Satellite rules (Architecture/mobile-satellite-spec.md):
 *  - the phone holds a snapshot COPY + vocab COPIES + its own pending rows;
 *    the desktop archive stays the only source of truth
 *  - the phone never mints ids and never runs the engine: captured rows sit
 *    in the pending log (the page's own pending overlay displays them) until
 *    they fold into the desktop at the next sync
 *  - vocabulary is read-only here; manage screens work on the desktop
 *
 * The two ==== SPLICE ==== placeholders below are replaced at build time
 * with the marked blocks of navigator/serve.js, so the row validation and
 * vocabulary reading are the desktop's own code, never a copy that drifts
 * (validTimestamp's strict-subset guarantee travels with it).
 */
(function () {
  "use strict";

  var ROOT = "data"; // the OPFS directory holding the phone's working copy
  var PENDING_LOG = "tasks.log.jsonl";
  var CLAIMED_LOG = "tasks.log.claimed.jsonl";
  var SNAPSHOT = "snapshot.json";
  var BUCKETS_FILE = "buckets.json";
  var TAGS_FILE = "context-tags.json";

  var VALID_OPS = ["create", "update", "complete", "delete"]; // defined on both sides of the splice

  const OFFSET_NO_COLON = /([+-]\d{2})(\d{2})$/;
// Python fromisoformat: date [sep time [offset]]; time HH[:MM[:SS[.frac]]];
// offset ±HH:MM[:SS[.frac]]. The engine truncates over-long fractions itself.
// Deliberately narrower than fromisoformat on one point: it accepts ANY single
// character as the date/time separator (so "2026-07-08+10:00" parses, the "+"
// eaten as separator and 10:00 read as a TIME). Only [T ] is honoured here —
// rows this validator accepts are a strict subset of what the engine parses
// (proven by the parity corpus in test_serve.js), so nothing appendable can
// ever be batch-fatal.
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.\d+)?)?)?(?:[+-](\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,6})?)?)?)?$/;

function validTimestamp(value) {
  if (typeof value !== "string") return false;
  let text = value.trim();
  if (text.endsWith("Z") || text.endsWith("z")) text = text.slice(0, -1) + "+00:00";
  text = text.replace(OFFSET_NO_COLON, "$1:$2");
  const m = ISO_RE.exec(text);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return false; // 2026-02-30, month 13, … — fromisoformat rejects these
  }
  if (m[4] !== undefined && +m[4] > 23) return false;
  if (m[5] !== undefined && +m[5] > 59) return false;
  if (m[6] !== undefined && +m[6] > 59) return false;
  if (m[7] !== undefined && (+m[7] > 23 || +m[8] > 59)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// event-row validation (navigator-spec.md section 2, serve-script rules)

function validStatusOverride(v) {
  return v === null || v === "doing" || v === "done";
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Returns an error string, or null when the row may be appended.
function validateEvent(row) {
  if (!isPlainObject(row)) return "row is not a JSON object";
  const op = row.op;
  if (VALID_OPS.indexOf(op) === -1) {
    return "op must be one of " + VALID_OPS.join("/") + "; got " + JSON.stringify(op === undefined ? null : op);
  }
  if (!("task_id" in row)) return "row has no task_id key";
  const taskId = row.task_id;
  if (op === "create") {
    if (taskId !== null) return "create rows must have task_id null; got " + JSON.stringify(taskId);
    if (!isPlainObject(row.fields)) return "create row has no fields object";
  } else if (typeof taskId !== "string" || !taskId) {
    return "task_id must be a non-empty string for " + JSON.stringify(op) + "; got " + JSON.stringify(taskId === undefined ? null : taskId);
  }
  if (op === "update" && !isPlainObject(row.set)) return "update row has no set object";
  if (!validTimestamp(row.timestamp)) {
    return typeof row.timestamp === "string"
      ? "unparseable timestamp: " + JSON.stringify(row.timestamp)
      : "missing or non-string timestamp";
  }
  const container = op === "create" ? row.fields : op === "update" ? row.set : null;
  if (isPlainObject(container) && "status_override" in container && !validStatusOverride(container.status_override)) {
    return "illegal status_override " + JSON.stringify(container.status_override) +
      " (waiting/ready are computed, never stored)";
  }
  return null;
}


  function normalizeVocabEntry(v) {
  if (typeof v === "string" && v) {
    return { name: v, description: "", archived: false };
  }
  if (isPlainObject(v) && typeof v.name === "string" && v.name) {
    return {
      name: v.name,
      description: typeof v.description === "string" ? v.description : "",
      archived: v.archived === true
    };
  }
  return null;
}

function normalizeVocabList(raw) {
  return raw.map(normalizeVocabEntry).filter(function (v) { return v !== null; });
}


  // --------------------------------------------------------------------------
  // OPFS boot

  var bootPromise = null;

  function boot() {
    if (!bootPromise) {
      bootPromise = Promise.all([import("./storage-opfs.js"), navigator.storage.getDirectory()])
        .then(function (loaded) {
          var opfs = loaded[0];
          var opfsRoot = loaded[1];
          return opfsRoot.getDirectoryHandle(ROOT, { create: true }).then(function () {
            // Ask Android not to evict the origin's data; a denial is survivable
            // (only un-synced rows are ever at risk — satellite rule).
            if (navigator.storage.persist) navigator.storage.persist().catch(function () {});
            return opfs.opfsStorage(opfsRoot);
          });
        });
    }
    return bootPromise;
  }

  function errText(err) {
    return String(err && err.message ? err.message : err);
  }

  function isMissing(err) {
    return !!(err && err.code === "ENOENT");
  }

  // --------------------------------------------------------------------------
  // state assembly — the phone twin of serve.js buildState()

  function readLog(store, name, rows, errors) {
    return store.readText(ROOT + "/" + name).then(function (text) {
      text.split("\n").forEach(function (line, i) {
        var trimmed = line.trim();
        if (!trimmed) return;
        var row;
        try {
          row = JSON.parse(trimmed);
        } catch (err) {
          errors.push(name + ":" + (i + 1) + ": invalid JSON");
          return;
        }
        if (!isPlainObject(row)) {
          errors.push(name + ":" + (i + 1) + ": row is not a JSON object");
          return;
        }
        rows.push(row);
      });
    }, function (err) {
      if (!isMissing(err)) errors.push("could not read " + name + ": " + errText(err));
    });
  }

  function readVocab(store, name, key, errors) {
    return store.readText(ROOT + "/" + name).then(function (text) {
      var data = JSON.parse(text);
      if (data && Array.isArray(data[key])) return normalizeVocabList(data[key]);
      errors.push(name + " has no " + JSON.stringify(key) + " list");
      return [];
    }, function (err) {
      errors.push(isMissing(err)
        ? name + " not found on this phone — sync a copy from the desktop"
        : "could not read " + name + ": " + errText(err));
      return [];
    }).catch(function (err) {
      errors.push("could not read " + name + ": " + errText(err));
      return [];
    });
  }

  function stateBody() {
    return boot().then(function (store) {
      var out = {
        snapshot: null,
        snapshot_error: null,
        pending: [],
        pending_errors: [],
        buckets: [],
        tags: [],
        vocab_errors: []
      };
      return store.readText(ROOT + "/" + SNAPSHOT).then(function (text) {
        try {
          out.snapshot = JSON.parse(text);
        } catch (err) {
          out.snapshot_error = "could not read " + SNAPSHOT + ": " + errText(err);
        }
      }, function (err) {
        out.snapshot_error = isMissing(err)
          ? "no data on this phone yet — sync a copy from the desktop"
          : "could not read " + SNAPSHOT + ": " + errText(err);
      }).then(function () {
        // Claimed first, matching the desktop: those rows fold before fresh ones.
        return readLog(store, CLAIMED_LOG, out.pending, out.pending_errors);
      }).then(function () {
        return readLog(store, PENDING_LOG, out.pending, out.pending_errors);
      }).then(function () {
        return readVocab(store, BUCKETS_FILE, "buckets", out.vocab_errors);
      }).then(function (buckets) {
        out.buckets = buckets;
        return readVocab(store, TAGS_FILE, "tags", out.vocab_errors);
      }).then(function (tags) {
        out.tags = tags;
        return out;
      });
    });
  }

  // --------------------------------------------------------------------------
  // the /api/ shim

  function jsonResponse(status, body) {
    return {
      ok: status >= 200 && status < 300,
      status: status,
      json: function () { return Promise.resolve(body); }
    };
  }

  function stateResponse() {
    return stateBody().then(function (body) {
      return jsonResponse(200, body);
    }, function (err) {
      return jsonResponse(500, { error: "phone storage failed: " + errText(err) });
    });
  }

  function eventResponse(bodyText) {
    if (!bodyText) return Promise.resolve(jsonResponse(400, { error: "missing or oversized request body" }));
    var row;
    try {
      row = JSON.parse(bodyText);
    } catch (err) {
      return Promise.resolve(jsonResponse(400, { error: "body is not valid JSON: " + errText(err) }));
    }
    var error = validateEvent(row);
    if (error !== null) return Promise.resolve(jsonResponse(400, { error: error }));
    return boot().then(function (store) {
      return store.openAppend(ROOT + "/" + PENDING_LOG).then(function (file) {
        return file.appendLine(JSON.stringify(row)).then(function () { return file.close(); });
      });
    }).then(function () {
      return jsonResponse(200, { ok: true });
    }, function (err) {
      return jsonResponse(500, { error: "append failed: " + errText(err) });
    });
  }

  var realFetch = window.fetch.bind(window);

  window.fetch = function (url, opts) {
    var pathname = typeof url === "string" ? url.split("?")[0] : "";
    if (pathname === "/api/state") return stateResponse();
    if (pathname === "/api/event") return eventResponse(opts && opts.body);
    if (pathname === "/api/vocab") {
      return Promise.resolve(jsonResponse(400, {
        error: "Vocabulary is managed on the desktop — this phone carries a read-only copy."
      }));
    }
    if (pathname === "/api/reconcile") {
      // Normally unreachable (window.reconcile is overridden below); kept as a
      // truthful no-op so nothing breaks if it ever is reached.
      return stateBody().then(function (body) {
        return jsonResponse(200, {
          ok: true,
          summary: { applied: 0, created_ids: [], swept: [], warnings: [] },
          state: body
        });
      });
    }
    return realFetch(url, opts);
  };

  // --------------------------------------------------------------------------
  // docking — one round trip with the desktop's POST /api/dock (spec §5):
  // ship every pending row (possibly none), the desktop validates, appends,
  // reconciles, and answers with a fresh snapshot + vocab copy.

  var DOCK_KEY = "braincrumbs.satellite.dock";
  var dockBusy = false;

  function dockSettings() {
    try {
      var parsed = JSON.parse(window.localStorage.getItem(DOCK_KEY) || "null");
      return parsed && parsed.url && parsed.token ? parsed : null;
    } catch (err) {
      return null;
    }
  }

  function askDockSettings() {
    var existing = dockSettings() || {};
    var url = window.prompt(
      "Desktop address on the home Wi-Fi (start it with --lan), e.g. http://192.168.1.50:8765",
      existing.url || "http://");
    if (!url || !url.trim() || url.trim() === "http://") return null;
    var token = window.prompt("Dock token (the contents of dock.token beside the desktop data)",
      existing.token || "");
    if (!token || !token.trim()) return null;
    var settings = { url: url.trim().replace(/\/+$/, ""), token: token.trim() };
    window.localStorage.setItem(DOCK_KEY, JSON.stringify(settings));
    return settings;
  }

  function readPendingRows(store) {
    return store.readText(ROOT + "/" + PENDING_LOG).then(function (text) {
      return text.split("\n").filter(function (line) { return line.trim(); })
        .map(function (line) { return JSON.parse(line); });
    }, function (err) {
      if (isMissing(err)) return [];
      throw err;
    });
  }

  function summaryWords(summary, taskCount) {
    var created = (summary && summary.created_ids) || [];
    var updated = ((summary && summary.applied) || 0) - created.length;
    var archived = ((summary && summary.swept) || []).length;
    var parts = [];
    if (created.length) parts.push(created.length + " added");
    if (updated > 0) parts.push(updated + " updated");
    if (archived) parts.push(archived + " archived");
    return "Synced with the desktop" + (parts.length ? ": " + parts.join(", ") : "") +
      " — phone copy refreshed (" + taskCount + " task" + (taskCount === 1 ? "" : "s") + ")";
  }

  function dockSync(button) {
    if (dockBusy) return;
    var settings = dockSettings() || askDockSettings();
    if (!settings) return;
    dockBusy = true;
    var label = button ? button.textContent : "";
    if (button) button.textContent = "syncing…";
    function done() {
      dockBusy = false;
      if (button) button.textContent = label;
    }
    var theStore = null;
    boot().then(function (store) {
      theStore = store;
      return readPendingRows(store);
    }).then(function (rows) {
      var fetchOpts = {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dock-Token": settings.token },
        body: JSON.stringify({ rows: rows })
      };
      // From the HTTPS-installed page, targetAddressSpace:"private" asks
      // Chrome's permission to reach the plain-HTTP LAN address (private
      // network access). It must NOT be set when the target is loopback —
      // Chrome rejects the address-space mismatch outright (seen in the
      // acceptance drive, which docks against 127.0.0.1).
      if (window.location.protocol === "https:") {
        fetchOpts.targetAddressSpace = "private";
      }
      return realFetch(settings.url + "/api/dock", fetchOpts).then(function (response) {
        return response.json().catch(function () { return {}; }).then(function (body) {
          if (!response.ok) {
            window.showBanner("Sync failed (" + response.status + "): " + String(body.error || "unknown error"));
            return null;
          }
          if (body.ok !== true) {
            // The rows are durably the desktop's now (they wait in its pending
            // log), so the phone log clears — but the copy stays as it was.
            return theStore.unlink(ROOT + "/" + PENDING_LOG).catch(function () {}).then(function () {
              window.showBanner("Your " + rows.length + " change" + (rows.length === 1 ? "" : "s") +
                " reached the desktop, but its reconcile failed: " + String(body.error || "unknown error") +
                " — the phone copy is unchanged; sync again once the desktop is fixed.");
              return null;
            });
          }
          if (!body.snapshot) {
            window.showBanner("The desktop answered without a snapshot" +
              (body.snapshot_error ? " (" + body.snapshot_error + ")" : "") +
              " — the phone copy is unchanged.");
            return null;
          }
          return Promise.all([
            theStore.writeText(ROOT + "/" + SNAPSHOT, JSON.stringify(body.snapshot, null, 2) + "\n"),
            theStore.writeText(ROOT + "/" + BUCKETS_FILE, JSON.stringify({ buckets: body.buckets || [] }, null, 2) + "\n"),
            theStore.writeText(ROOT + "/" + TAGS_FILE, JSON.stringify({ tags: body.tags || [] }, null, 2) + "\n")
          ]).then(function () {
            return theStore.unlink(ROOT + "/" + PENDING_LOG).catch(function (err) {
              if (!isMissing(err)) throw err;
            });
          }).then(function () {
            var count = Array.isArray(body.snapshot.tasks) ? body.snapshot.tasks.length : 0;
            window.App.notice = { message: summaryWords(body.summary, count), lines: body.vocab_errors || [] };
            window.fetchState();
          });
        });
      });
    }).catch(function (err) {
      window.showBanner("Could not reach the desktop at " + settings.url +
        " — same Wi-Fi, started with --lan? (" + errText(err) + ")");
    }).then(done, done);
  }

  function addDockUi() {
    var wrap = document.createElement("div");
    wrap.id = "satDock";
    wrap.style.cssText = "position:fixed;right:10px;bottom:28px;z-index:6;display:flex;gap:6px;align-items:center;";
    var sync = document.createElement("button");
    sync.textContent = "⇅ Sync";
    sync.title = "send captured changes to the desktop and bring back a fresh copy";
    sync.style.cssText = "padding:8px 14px;border-radius:20px;border:1px solid #2c7a39;" +
      "background:#e7f4ea;color:#2c7a39;font:inherit;box-shadow:0 1px 4px rgba(0,0,0,0.2);cursor:pointer;";
    sync.addEventListener("click", function () { dockSync(sync); });
    var cfg = document.createElement("button");
    cfg.textContent = "✎";
    cfg.title = "change the desktop address or dock token";
    cfg.style.cssText = "padding:8px 10px;border-radius:20px;border:1px solid #6b7280;" +
      "background:#eef0f2;color:#6b7280;font:inherit;cursor:pointer;";
    cfg.addEventListener("click", askDockSettings);
    wrap.appendChild(sync);
    wrap.appendChild(cfg);
    // Outside #app on purpose: the page's render() rebuilds #app wholesale.
    document.body.appendChild(wrap);
  }

  // --------------------------------------------------------------------------
  // page adaptation — the phone does not reconcile; rows wait for the sync.
  // The page's top-level function declarations are globals, so replacing
  // window.reconcile rebinds every internal call site too.

  function satelliteReconcile(auto) {
    auto = auto === true;
    if (auto) return; // emits already land in the pending overlay; nothing folds here
    var count = window.App && App.raw && App.raw.pending ? App.raw.pending.length : 0;
    App.notice = {
      message: count === 0
        ? "Phone copy — nothing waiting to sync"
        : "Phone copy — " + count + " change" + (count === 1 ? "" : "s") +
          " waiting to sync to the desktop",
      lines: []
    };
    window.render();
  }

  document.addEventListener("DOMContentLoaded", function () {
    if (typeof window.reconcile === "function" && typeof window.render === "function") {
      window.reconcile = satelliteReconcile;
    }
    addDockUi();
    if ("serviceWorker" in navigator && window.location.protocol !== "file:") {
      navigator.serviceWorker.register("./sw.js").catch(function () {});
    }
  });
})();
