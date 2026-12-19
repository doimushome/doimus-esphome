# doimus-esphome

ESPHome devices via the REST API (requires `web_server:` in your ESPHome YAML).

## Setup

1. Add `web_server:` to your ESPHome device config and flash it.
2. Install plugin: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-esphome", "source": "github", "native": true`
3. Add device IPs in config.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `devices` | string[] | — | ESPHome device IPs (one per line) |
| `pollInterval` | int | 10 | Poll interval in seconds |

## Devices

| Entity type | Doimus type | Capabilities |
|---|---|---|
| `sensor-*` | sensor | auto-detected from unit (°C, %, etc.) |
| `binary_sensor-*` | sensor (`presence_sensor` for occupancy-only entities) | motion, contact, leak, smoke, gas, occupancy, battery_low |
| `switch-*` | switch | `on` |
| `light-*` | light | `on`, `brightness` |
| `fan-*` | fan | `on` |
| `cover-*` | blind | `position` |

Protocol reference: [homebridge-esphome-hv2](https://github.com/BrauCadena/homebridge-esphome-hv2) (GPL-3.0). No code from it is used — see [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](./LICENSE.md).
