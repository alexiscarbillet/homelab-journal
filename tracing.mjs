// OpenTelemetry tracing, loaded before the app: `node --import ./tracing.mjs server.js`.
//
// Does nothing unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set (the homelab-app chart sets it
// with OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES and OTEL_TRACES_SAMPLER). When enabled:
//   - one span per incoming HTTP request (not /healthz or /metrics), named "<METHOD> <path>"
//     with numeric and hex ids replaced by ":id"; a W3C traceparent from Traefik makes it a
//     child of Traefik's span, so a request is one trace from the ingress to the app
//   - one span per outgoing fetch() (undici) and http(s) request, with traceparent injected
//   - spans are batched and sent as OTLP/protobuf to VictoriaTraces; pending spans are flushed
//     when the process exits normally (after the server has closed)
// Tracing never stops the app: if the SDK fails to start, the app runs without it.
// The same file is used by every homelab app; keep the copies identical.

import { register } from "node:module";

const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;

if (endpoint && process.env.OTEL_SDK_DISABLED !== "true") {
  try {
    // ESM: lets the instrumentations patch modules imported by server.js (node:http, undici).
    register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);
    process.env.OTEL_SEMCONV_STABILITY_OPT_IN ??= "http";

    const [
      { context, propagation, trace },
      { AsyncLocalStorageContextManager },
      { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator },
      sdk,
      { OTLPTraceExporter },
      { registerInstrumentations },
      { HttpInstrumentation },
      { UndiciInstrumentation },
      { defaultResource, detectResources, envDetector }
    ] = await Promise.all([
      import("@opentelemetry/api"),
      import("@opentelemetry/context-async-hooks"),
      import("@opentelemetry/core"),
      import("@opentelemetry/sdk-trace"),
      import("@opentelemetry/exporter-trace-otlp-proto"),
      import("@opentelemetry/instrumentation"),
      import("@opentelemetry/instrumentation-http"),
      import("@opentelemetry/instrumentation-undici"),
      import("@opentelemetry/resources")
    ]);

    // OTEL_TRACES_SAMPLER / OTEL_TRACES_SAMPLER_ARG (SDK 3 leaves them to the caller).
    const sampler = (() => {
      const ratio = Number.parseFloat(process.env.OTEL_TRACES_SAMPLER_ARG ?? "1");
      const byRatio = new sdk.TraceIdRatioBasedSampler(Number.isFinite(ratio) ? ratio : 1);
      switch (process.env.OTEL_TRACES_SAMPLER ?? "parentbased_always_on") {
        case "always_on": return new sdk.AlwaysOnSampler();
        case "always_off": return new sdk.AlwaysOffSampler();
        case "traceidratio": return byRatio;
        case "parentbased_always_off": return new sdk.ParentBasedSampler({ root: new sdk.AlwaysOffSampler() });
        case "parentbased_traceidratio": return new sdk.ParentBasedSampler({ root: byRatio });
        default: return new sdk.ParentBasedSampler({ root: new sdk.AlwaysOnSampler() });
      }
    })();

    const provider = new sdk.TracerProvider({
      resource: defaultResource().merge(detectResources({ detectors: [envDetector] })),
      sampler,
      spanProcessors: [
        new sdk.BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: endpoint }), scheduledDelayMillis: 2000 })
      ]
    });
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new CompositePropagator({
      propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()]
    }));
    trace.setGlobalTracerProvider(provider);

    const IGNORED = /^\/(?:healthz|metrics)(?:[/?]|$)/;
    const ID = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
    const route = (url) =>
      url.split("?")[0].split("/").map((part) => (ID.test(part) ? ":id" : part)).join("/") || "/";

    registerInstrumentations({
      tracerProvider: provider,
      instrumentations: [
        new HttpInstrumentation({
          ignoreIncomingRequestHook: (req) => IGNORED.test(req.url ?? "/"),
          requestHook: (span, req) => {
            // Incoming requests only: an IncomingMessage has .url, an outgoing ClientRequest has not.
            if (typeof req.url === "string" && req.method) span.updateName(`${req.method} ${route(req.url)}`);
          }
        }),
        new UndiciInstrumentation()
      ]
    });

    process.once("beforeExit", () => {
      provider.shutdown().catch(() => {});
    });

    console.log(JSON.stringify({
      level: "info",
      event: "tracing_enabled",
      service: process.env.OTEL_SERVICE_NAME ?? null,
      endpoint
    }));
  } catch (error) {
    console.error(JSON.stringify({
      level: "warn",
      event: "tracing_disabled",
      message: error instanceof Error ? error.message : String(error)
    }));
  }
}
