# HTTP tool plugins

A plugin lets one installation query a public JSON service for facts in conversation, scheduled research and event watches. The model chooses a tool and supplies structured arguments. The application owns the endpoint, credential, deadlines and chat permissions. Plugins cannot send messages, create schedules or run scripts.

## Install a plugin

1. Put each trusted manifest in its own folder, for example `plugins/transit/plugin.json`. Keep this directory under operator control. Descriptions and instructions enter the system prompt for authorized chats. Never put secrets or private details in them.
2. Set `PLUGINS_DIR=./plugins` relative to the working directory or use an absolute path. In Docker mount that directory read-only and set the path inside the container. The root `plugins/` directory is excluded from Git and Docker builds.
3. For authenticated services set the plugin's key in the process environment or the installation's private `.env`. Restart the instance. The source and compiled binary load the same files at startup.
4. Try a question in an authorized chat. Check startup warnings if a tool is missing. An unreadable configured root stops startup. Invalid plugins, duplicate tools and missing credentials skip the affected plugin. To disable a plugin, set its `enabled` field to false and restart. Unset `PLUGINS_DIR` to disable all external plugins.

## Example manifest

Use the following example with your service's HTTPS origin, path and field names. The domain below is reserved for documentation.

```json
{
  "id": "transit",
  "name": "Transit board",
  "version": "1.0.0",
  "enabled": true,
  "type": "http",
  "chats": ["group"],
  "modes": ["conversation", "scheduled", "event_watch"],
  "baseUrl": "https://transit.example.org",
  "authentication": {
    "type": "header",
    "name": "X-API-Key",
    "env": "PLUGIN_TRANSIT_KEY"
  },
  "instructions": "./instructions.md",
  "staleField": "stale",
  "updatedAtField": "updated",
  "tools": [
    {
      "name": "departures",
      "description": "Published train departures for a station and day.",
      "method": "GET",
      "path": "/v1/services",
      "parameters": {
        "station": { "type": "string", "required": true },
        "date": { "type": "string", "format": "date" }
      }
    }
  ]
}
```

For this example, write `plugins/transit/instructions.md` with guidance such as “Use station-local dates. A scheduled time alone cannot confirm departure.” Omit the instructions field when no file is needed.

- The folder must match the plugin ID. IDs and globally unique tool names use lowercase letters, digits and underscores, starting with a letter. The first valid definition in folder order wins. A manifest can define up to 16 tools.
- Choose the authorized `group`, the account's `direct` chat or both. This narrows existing channel access. Each mode is opt-in. Scheduled reports and their conditional actions use `scheduled`. Independent watches use `event_watch`.
- Use a canonical HTTPS origin without a trailing slash and fixed paths such as `/v1/services`. Parameters become query values. Types are `string` (up to 160 characters), `integer` and `boolean`. Strings can use the `date` format for YYYY-MM-DD. Each field accepts an optional description and defaults to optional.
- Omit authentication for a public endpoint. Otherwise the only credential binding is `PLUGIN_<UPPERCASE_ID>_KEY`. Use an `X-*` header or `Authorization`. The environment value is the complete header value. Never put credentials in URLs or parameter values.
- Responses must be JSON objects or arrays. If the optional top-level `staleField` is configured, only literal false admits the response as evidence. A stale response provides a limitation and optionally the ISO timestamp from `updatedAtField`. The bot withholds the payload from event verification.
- Each request has a ten-second deadline and a 64 KiB response limit. Use focused endpoints. Individual lookups in the conversation loop share an 8,000-character evidence limit per result. The client checks public addresses, pins the connection and rejects redirects. Private parameters, unknown fields and duplicate calls within a turn are blocked.

## Execution

A scoped registry combines the built-in web and weather tools with authorized manifests. The shared executor validates control blocks and applies deadlines before invoking a transport. Only validated query parameters go to the endpoint. Returned material is untrusted data. Use services whose results are suitable for the chat and configured AI providers.

Normal chat uses its existing generation loop. Live verification, reports and watches can make an additional model call to choose an initial source from the public query. Web lookup remains available for missing coverage and requested domains. Watches keep their existing schedule, confirmation checks and delivery limits. Installing a plugin never starts polling.
