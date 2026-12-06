# Diagnostics and data sharing

This fork does not send product usage events, T3 Connect client traces, or mobile crash and startup reports. On mobile, startup crash records can still be reviewed and copied locally.

## Agent activity for mobile notifications

When **Publish agent activity** is enabled, a relay with activity wake support receives a signed
wake signal identifying the environment. T3 Connect and Firebase can see the recipient,
environment ID and delivery timing. An approved Android phone reads notification details from
the host over its encrypted connection. Private relays always use this mode.

If the official relay does not support activity wakes, the host uses compatibility notifications.
The official relay can read environment and thread IDs, project and thread titles, model names,
activity status, timestamps and notification links. Push providers can read the notification
content generated from that metadata. Transport uses HTTPS, but this metadata is not end-to-end
encrypted. Notification metadata does not include chat messages, tool output, files, provider
credentials or activity detail fields. Project and thread titles can themselves contain sensitive
information.

To stop publishing, turn off **Publish agent activity** under **Settings > Sharing & access** on
the host. Notification preferences on each phone control what it displays.
See [mobile notifications](./mobile-notifications.md).

## Export diagnostics to your own receiver

To send traces, metrics, or logs to an OpenTelemetry receiver, open
**Settings > Maintenance > Diagnostics**, select an environment, and enter each signal's OTLP HTTP
endpoint under **OpenTelemetry export** (for example `http://localhost:4318/v1/traces`). Save, then
restart that environment's server. The receiver must be reachable from the server's machine.
**Test** sends an empty export from the server to check an endpoint before or after you save it;
saved endpoints are checked when the section opens. Checks send authentication headers only to
the signal's currently running endpoint and do not follow redirects. To check a new endpoint
that requires authentication, save it and restart the server first.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` environment variables override the saved
settings. An overridden signal shows **Set by environment** and names the variable that set it, and its
**Test** checks the running endpoint instead of the field. Use `T3CODE_OTLP_HEADERS` /
`T3CODE_OTLP_PROTOCOL=http/protobuf` (or the matching `OTEL_EXPORTER_OTLP_*` variables) for a signal
set by environment. Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor
`OTEL_EXPORTER_OTLP_*HEADERS`); for a collector that needs auth headers, set its endpoint with
`T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` /
`OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
