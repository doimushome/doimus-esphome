const os = require("os");

let pollTimer = null;
let pollInFlight = false;
const deviceRegistry = new Map();
let savedApi = null;
let log = null;

// The plugin talks to devices on the LAN, over plain HTTP on port 80.
async function httpRequest(host, path, method = "GET", body = null, timeoutMs = 5000) {
  let resp;
  try {
    resp = await fetch(`http://${host}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === "AbortError") throw new Error("timeout");
    throw err;
  }
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp;
}

function sanitizeId(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "_");
}

// [capability, readout label, readout unit, test] — the test decides which
// capability an entity gets, the label and unit are what the readout shows.
// The order is the matching order: the first rule that matches wins.
const SENSOR_CAPS = [
  ["temperature", "Temperature", "celsius", (d, u) => u.includes("°c") || d.includes("temperature") || d.includes("temp")],
  ["humidity", "Humidity", "%", (d, u) => u.includes("%") && (d.includes("humidity") || d.includes("humid"))],
  ["illuminance", "Illuminance", "lux", (d, u) => u.includes("lx") || u.includes("lux") || d.includes("illuminance")],
  ["battery", "Battery", "%", (d) => d.includes("battery") && !d.includes("low")],
  ["power", "Power", "W", (d, u) => u.includes("w") || d.includes("power") || d.includes("watt")],
  ["energy", "Energy", "kWh", (d, u) => u.includes("kwh") || u.includes("wh") || d.includes("energy")],
  ["voltage", "Voltage", "V", (d, u) => u.includes("v") || d.includes("voltage")],
  ["current", "Current", "A", (d, u) => u.includes("a") || d.includes("current")],
  ["pressure", "Pressure", "hPa", (d, u) => d.includes("pressure") || u.includes("pa") || u.includes("hpa")],
  ["co2", "CO₂", "ppm", (d) => d.includes("co2")],
  ["pm25", "PM2.5", "µg/m³", (d) => d.includes("pm2.5") || d.includes("pm25")],
  ["pm10", "PM10", "µg/m³", (d) => d.includes("pm10")],
  ["wind_speed", "Wind speed", "m/s", (d, u) => d.includes("speed") || u.includes("m/s") || u.includes("km/h")],
];

function inferSensorCap(entity) {
  const id = entity.id.toLowerCase();
  const unit = (entity.unit_of_measurement || "").toLowerCase();
  const match = SENSOR_CAPS.find(([, , , test]) => test(id, unit));
  return match ? match[0] : null;
}

const BINARY_CAP_RULES = [
  ["motion", (d) => d.includes("motion") || d.includes("pir")],
  ["contact", (d) => d.includes("contact") || d.includes("door") || d.includes("window") || d.includes("open")],
  ["leak", (d) => d.includes("leak") || d.includes("water") || d.includes("flood") || d.includes("moisture")],
  ["smoke", (d) => d.includes("smoke") || d.includes("fire")],
  ["gas", (d) => d.includes("gas") || d.includes("co") || d.includes("methane")],
  ["occupancy", (d) => d.includes("presence") || d.includes("occupancy")],
  ["battery_low", (d) => d.includes("battery_low") || d.includes("battery-low")],
];

function inferBinarySensorCap(entity) {
  const id = entity.id.toLowerCase();
  const match = BINARY_CAP_RULES.find(([, test]) => test(id));
  return match ? match[0] : "contact";
}

function entityName(entityId) {
  return entityId
    .split("-")
    .slice(1)
    .join(" ")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const ENTITY_RULES = [
  ["sensor-", (entity, val) => {
    const cap = inferSensorCap(entity);
    const id = entity.id || "";
    const fallbackKey = entity.unit_of_measurement
      ? entity.unit_of_measurement.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase()
      : id.replace(/^sensor-/, "").replace(/[^a-zA-Z0-9_]/g, "_");
    return { type: "sensor", capabilities: cap ? [cap] : [], state: { [cap || fallbackKey]: val } };
  }],
  ["binary_sensor-", (entity, val) => {
    const cap = inferBinarySensorCap(entity);
    const id = entity.id.toLowerCase();
    const onlyOccupancy = cap === "occupancy" && BINARY_CAP_RULES.filter(([, test]) => test(id)).length === 1;
    return { type: onlyOccupancy ? "presence_sensor" : "sensor", capabilities: [cap], state: { [cap]: !!val } };
  }],
  ["switch-", (entity, val) => ({ type: "switch", capabilities: ["on"], state: { on: !!val } })],
  ["light-", (entity, val) => {
    const brightness = entity.attributes?.brightness ?? entity.state?.brightness ?? 100;
    return { type: "light", capabilities: ["on", "brightness"], state: { on: !!val, brightness } };
  }],
  ["fan-", (entity, val) => ({ type: "fan", capabilities: ["on"], state: { on: !!val } })],
  ["cover-", (entity, val) => {
    const pos = entity.attributes?.current_position ?? entity.attributes?.position;
    return { type: "blind", capabilities: ["position"], state: { position: pos !== undefined ? Number(pos) : (val ? 100 : 0) } };
  }],
];

async function pollDevice(ip, api) {
  let states;
  try {
    const resp = await httpRequest(ip, "/api/states");
    states = await resp.json().catch(() => null);
  } catch (e) {
    log("debug", `Device ${ip} unreachable: ${e.message}`);
    return;
  }
  if (!Array.isArray(states)) return;

  const ns = sanitizeId(ip);
  const seen = new Set();

  for (const entity of states) {
    const raw = entity.id || "";
    if (!raw) continue;

    const did = `${ns}-${sanitizeId(raw)}`;
    seen.add(did);

    const val = (() => {
      const state = entity.state;
      if (typeof state === "boolean") return state;
      const s = String(state).toLowerCase();
      if (s === "on" || s === "true" || s === "open") return true;
      if (s === "off" || s === "false" || s === "closed") return false;
      const n = parseFloat(state);
      return isNaN(n) ? state : n;
    })();

    const rule = ENTITY_RULES.find(([prefix]) => raw.startsWith(prefix));
    if (!rule) continue;
    const { type, capabilities, state } = rule[1](entity, val);

    const name = entityName(raw);

    if (!deviceRegistry.has(did)) {
      const descriptor = (type === "sensor" || type === "presence_sensor") ? (() => {
        const cap = capabilities[0];
        if (!cap) return undefined;
        const row = SENSOR_CAPS.find(([n]) => n === cap);
        if (!row) return undefined;
        return {
          ui: {
            sections: [
              { title: "Sensor", rows: [{ type: "value", key: cap, label: row[1], unit: row[2] }] },
            ],
          },
        };
      })() : undefined;

      api.registerDevice({
        id: did,
        name,
        type,
        capabilities,
        state,
        metadata: descriptor,
      });
      log("info", `Registered ${type}: ${name} (${ip})`);
      deviceRegistry.set(did, { ip, entityId: raw, type });
    } else {
      api.updateDeviceState(did, state);
    }
  }

  const staleIds = [...deviceRegistry.keys()].filter((did) => !seen.has(did));
  for (const did of staleIds) deviceRegistry.delete(did);
}

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi.getConfig() || {};
  const ips = (config.devices || []).map((s) => String(s).trim()).filter(Boolean);
  if (ips.length === 0) return { ok: false, message: "No ESPHome device IPs configured." };

  const reachable = [];
  const unreachable = [];
  for (const ip of ips) {
    try {
      await httpRequest(ip, "/api/states");
      reachable.push(ip);
    } catch {
      unreachable.push(ip);
    }
  }
  if (reachable.length === 0) return { ok: false, message: `No ESPHome device answered at ${ips.join(", ")}.` };
  if (unreachable.length > 0) {
    return { ok: true, message: `Connected to ${reachable.join(", ")}. Unreachable: ${unreachable.join(", ")}.` };
  }
  return { ok: true, message: `Connected to ${reachable.join(", ")}.` };
}

// The subnets to try, most likely first. The host's own interfaces name
// the real LAN on a host that shares its network namespace (production runs
// network_mode: host); the well-known home ranges are the fallback for a
// container that only sees a docker bridge.
function detectSubnets() {
  const set = new Set();
  for (const name of Object.keys(os.networkInterfaces())) {
    if (/^(lo|docker\d*|br-|veth|virbr)/.test(name)) continue;
    for (const address of os.networkInterfaces()[name] || []) {
      if (address.family !== "IPv4" && address.family !== 4) continue;
      if (address.internal) continue;
      if (!isPrivateIPv4(address.address)) continue;
      set.add(address.address.replace(/\.\d+$/, ""));
    }
  }
  for (const p of ["192.168.1", "192.168.0", "192.168.2", "10.0.0", "10.0.1"]) {
    set.add(p);
  }
  return Array.from(set);
}

// RFC 1918 private ranges only — a public address is never the LAN.
function isPrivateIPv4(address) {
  const octets = String(address).split(".").map(Number);
  const in10 = octets[0] === 10;
  const in172 = octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  const in192 = octets[0] === 192 && octets[1] === 168;
  return in10 || in172 || in192;
}

// The subnet this process sits on — there is no point sweeping it, the
// devices we are looking for are somewhere else.
function ownSubnet() {
  for (const name of Object.keys(os.networkInterfaces())) {
    for (const iface of os.networkInterfaces()[name] || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address.replace(/\.\d+$/, "");
      }
    }
  }
  return null;
}

async function probeEspHome(ip) {
  try {
    await httpRequest(ip, "/", "GET", null, 2000);
    return { ip };
  } catch {
    return null;
  }
}

// The LAN sweep: walk every subnet, probing hosts in batches until
// one subnet yields a device (or the budget runs out).
async function discoverEspHomeCandidates(budgetMs = DEFAULT_BUDGET_MS) {
  const own = ownSubnet();
  const prefixes = detectSubnets().filter((p) => p !== own);
  const deadline = Date.now() + budgetMs;

  for (const prefix of prefixes) {
    if (Date.now() >= deadline) break;
    const ips = [];
    for (let i = 1; i <= 254; i++) ips.push(prefix + "." + i);

    const found = [];
    for (let i = 0; i < ips.length; i += 64) {
      if (Date.now() >= deadline) break;
      const results = await Promise.all(ips.slice(i, i + 64).map(probeEspHome));
      for (const r of results) if (r) found.push(r);
    }

    if (found.length > 0) return found;
  }
  return [];
}

// The hub gives a plugin action 20s to answer, so the sweep is given a
// budget inside it. The startup path passes a longer one, since it is not
// bound by the action timeout.
const DEFAULT_BUDGET_MS = 14000;

module.exports = {
  async start(cfg, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[ESPHome] ${msg}`);

    api.onAction(async (action, params) => {
      if (action === "discover") return { candidates: await discoverEspHomeCandidates() };
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    let ips = (cfg.devices || []).map((s) => s.trim()).filter(Boolean);
    const interval = (cfg.pollInterval || 10) * 1000;

    if (!ips.length) {
      log("info", "No ESPHome device IPs configured; scanning the LAN...");
      try {
        // Startup is not bound by the action timeout, so the sweep may take
        // longer than the button-driven one.
        const candidates = await discoverEspHomeCandidates(60000);
        ips = candidates.map((c) => c.ip);
        if (ips.length) log("info", `Auto-discovered ${ips.length} ESPHome device(s)`);
        else { log("warn", "No ESPHome devices found on the LAN"); return; }
      } catch (err) {
        log("error", `Discovery failed: ${err.message}`);
        return;
      }
    }

    log("info", `ESPHome plugin started, ${ips.length} device(s)`);

    for (const ip of ips) {
      pollDevice(ip, api).catch((e) =>
        log("error", `Initial poll ${ip}: ${e.message}`),
      );
    }

    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await Promise.all(
          ips.map((ip) =>
            pollDevice(ip, api).catch((e) =>
              log("error", `Poll ${ip}: ${e.message}`),
            ),
          ),
        );
      } finally {
        pollInFlight = false;
      }
    }, interval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const entry = deviceRegistry.get(deviceId);
      if (!entry) return;

      const { ip, entityId, type } = entry;

      try {
        if (type === "switch" && key === "on") {
          const action = value ? "turn_on" : "turn_off";
          await httpRequest(ip, `/api/switch/${entityId}/${action}`, "POST");
          api.updateDeviceState(deviceId, { on: !!value });
        } else if (type === "light") {
          if (key === "on") {
            const action = value ? "turn_on" : "turn_off";
            await httpRequest(ip, `/api/light/${entityId}/${action}`, "POST");
            api.updateDeviceState(deviceId, { on: !!value });
          } else if (key === "brightness") {
            await httpRequest(ip, `/api/light/${entityId}/turn_on`, "POST", {
              brightness: Math.round(value),
            });
            api.updateDeviceState(deviceId, {
              brightness: Math.round(value),
              on: true,
            });
          }
        } else if (type === "fan" && key === "on") {
          const action = value ? "turn_on" : "turn_off";
          await httpRequest(ip, `/api/fan/${entityId}/${action}`, "POST");
          api.updateDeviceState(deviceId, { on: !!value });
        } else if (type === "blind" && key === "position") {
          try {
            await httpRequest(ip, `/api/cover/${entityId}/set_position`, "POST", {
              position: Math.round(value),
            });
          } catch (e) {
            if (value > 50) await httpRequest(ip, `/api/cover/${entityId}/open`, "POST");
            else await httpRequest(ip, `/api/cover/${entityId}/close`, "POST");
          }
          api.updateDeviceState(deviceId, { position: value });
        }
      } catch (e) {
        log("error", `Command failed for ${entityId}: ${e.message}`);
      }
    });
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollInFlight = false;
    deviceRegistry.clear();
  },
};
