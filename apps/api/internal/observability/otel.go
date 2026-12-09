package observability

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/contrib/instrumentation/runtime"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	lognoop "go.opentelemetry.io/otel/log/noop"

	metricnoop "go.opentelemetry.io/otel/metric/noop"
	"go.opentelemetry.io/otel/propagation"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	"go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.37.0"
	tracenoop "go.opentelemetry.io/otel/trace/noop"
)

const journeyHeader = "x-chalk-journey-id"

var runtimeMetricsOnce sync.Once

type Runtime struct {
	shutdown func(context.Context) error
}

func Start(ctx context.Context, config Config) (Runtime, error) {
	propagator := propagation.NewCompositeTextMapPropagator(propagation.TraceContext{}, propagation.Baggage{})
	endpoint := strings.TrimSpace(config.OTLPEndpoint)
	if endpoint == "" {
		otel.SetTracerProvider(tracenoop.NewTracerProvider())
		otel.SetMeterProvider(metricnoop.NewMeterProvider())
		otel.SetLoggerProvider(lognoop.NewLoggerProvider())
		otel.SetTextMapPropagator(propagator)
		return Runtime{}, nil
	}

	resource, err := resource.New(ctx,
		resource.WithAttributes(
			semconv.ServiceName(valueOrDefault(config.Service, "chalk-api")),
			semconv.ServiceVersion(valueOrDefault(config.Version, "dev")),
			semconv.DeploymentEnvironmentName(valueOrDefault(config.Environment, "local")),
		),
	)
	if err != nil {
		return Runtime{}, fmt.Errorf("create telemetry resource: %w", err)
	}

	traceOptions := []trace.TracerProviderOption{trace.WithResource(resource), trace.WithSampler(trace.ParentBased(trace.AlwaysSample())), trace.WithSpanProcessor(sessionSpanProcessor{})}
	meterOptions := []sdkmetric.Option{sdkmetric.WithResource(resource)}
	logOptions := []sdklog.LoggerProviderOption{sdklog.WithResource(resource)}
	collector, err := parseOTLPEndpoint(endpoint)
	if err != nil {
		return Runtime{}, err
	}
	// Every signal is gzipped: OTLP protobuf shrinks several times over, and production exports cross regions to Axiom.
	traceOptionsHTTP, metricOptionsHTTP, logOptionsHTTP := otlpHTTPOptions(collector, config.OTLPInsecure), otlpMetricHTTPOptions(collector, config.OTLPInsecure), otlpLogHTTPOptions(collector, config.OTLPInsecure)
	// Headers handed over in memory replace the OTEL_EXPORTER_OTLP_*_HEADERS variables, so an ingest
	// token a worker received from the control plane never enters the environment its children inherit.
	if config.OTLPHeaders.Traces != nil {
		traceOptionsHTTP = append(traceOptionsHTTP, otlptracehttp.WithHeaders(config.OTLPHeaders.Traces))
	}
	if config.OTLPHeaders.Metrics != nil {
		metricOptionsHTTP = append(metricOptionsHTTP, otlpmetrichttp.WithHeaders(config.OTLPHeaders.Metrics))
	}
	if config.OTLPHeaders.Logs != nil {
		logOptionsHTTP = append(logOptionsHTTP, otlploghttp.WithHeaders(config.OTLPHeaders.Logs))
	}
	traceExporter, err := otlptracehttp.New(ctx, traceOptionsHTTP...)
	if err != nil {
		return Runtime{}, fmt.Errorf("create OTLP trace exporter: %w", err)
	}
	metricExporter, err := otlpmetrichttp.New(ctx, metricOptionsHTTP...)
	if err != nil {
		return Runtime{}, fmt.Errorf("create OTLP metric exporter: %w", err)
	}
	logExporter, err := otlploghttp.New(ctx, logOptionsHTTP...)
	if err != nil {
		return Runtime{}, fmt.Errorf("create OTLP log exporter: %w", err)
	}
	traceOptions = append(traceOptions, trace.WithBatcher(traceExporter))
	meterOptions = append(meterOptions, sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExporter)))
	logOptions = append(logOptions, sdklog.WithProcessor(sdklog.NewBatchProcessor(logExporter)))

	traceProvider := trace.NewTracerProvider(traceOptions...)
	meterProvider := sdkmetric.NewMeterProvider(meterOptions...)
	logProvider := sdklog.NewLoggerProvider(logOptions...)
	otel.SetTracerProvider(traceProvider)
	otel.SetMeterProvider(meterProvider)
	otel.SetLoggerProvider(logProvider)
	otel.SetTextMapPropagator(propagator)
	runtimeMetricsOnce.Do(func() { runtime.Start(runtime.WithMeterProvider(meterProvider)) })

	return Runtime{shutdown: func(shutdownCtx context.Context) error {
		traceErr := traceProvider.Shutdown(shutdownCtx)
		metricErr := meterProvider.Shutdown(shutdownCtx)
		logErr := logProvider.Shutdown(shutdownCtx)
		if traceErr != nil {
			return fmt.Errorf("shutdown trace provider: %w", traceErr)
		}
		if metricErr != nil {
			return fmt.Errorf("shutdown metric provider: %w", metricErr)
		}
		if logErr != nil {
			return fmt.Errorf("shutdown log provider: %w", logErr)
		}
		return nil
	}}, nil
}

func otlpLogHTTPOptions(endpoint *url.URL, insecure bool) []otlploghttp.Option {
	options := []otlploghttp.Option{otlploghttp.WithCompression(otlploghttp.GzipCompression), otlploghttp.WithEndpointURL(otlpEndpointURL(endpoint, "/v1/logs"))}
	if insecure {
		options = append(options, otlploghttp.WithInsecure())
	}
	return options
}

func (r Runtime) Shutdown(ctx context.Context) error {
	if r.shutdown == nil {
		return nil
	}
	return r.shutdown(ctx)
}

func OTelHTTPMiddleware() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return otelhttp.NewHandler(keepServerSpan(next), "http.server.request")
	}
}

func otlpHTTPOptions(endpoint *url.URL, insecure bool) []otlptracehttp.Option {
	options := []otlptracehttp.Option{otlptracehttp.WithCompression(otlptracehttp.GzipCompression), otlptracehttp.WithEndpointURL(otlpEndpointURL(endpoint, "/v1/traces"))}
	if insecure {
		options = append(options, otlptracehttp.WithInsecure())
	}
	return options
}

func otlpMetricHTTPOptions(endpoint *url.URL, insecure bool) []otlpmetrichttp.Option {
	options := []otlpmetrichttp.Option{otlpmetrichttp.WithCompression(otlpmetrichttp.GzipCompression), otlpmetrichttp.WithEndpointURL(otlpEndpointURL(endpoint, "/v1/metrics"))}
	if insecure {
		options = append(options, otlpmetrichttp.WithInsecure())
	}
	return options
}

// parseOTLPEndpoint checks the collector URL before any exporter sees it: the exporters log a value they cannot
// parse verbatim, and the error here never repeats the value, so a URL carrying credentials stays out of stderr.
// Credentials belong in the OTLP headers, never in the URL.
func parseOTLPEndpoint(endpoint string) (*url.URL, error) {
	parsed, err := url.Parse(endpoint)
	switch {
	case err != nil:
		return nil, errors.New("invalid OTLP endpoint: not a URL")
	case parsed.Scheme != "http" && parsed.Scheme != "https":
		return nil, errors.New("invalid OTLP endpoint: scheme must be http or https")
	case parsed.Host == "":
		return nil, errors.New("invalid OTLP endpoint: missing host")
	case parsed.User != nil:
		return nil, errors.New("invalid OTLP endpoint: credentials belong in OTLP headers, not the URL")
	}
	return parsed, nil
}

func otlpEndpointURL(endpoint *url.URL, path string) string {
	withPath := *endpoint
	withPath.Path = path
	return withPath.String()
}

func TelemetryShutdownContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), 10*time.Second)
}

func journeyAttribute(journeyID string) attribute.KeyValue {
	return attribute.String("chalk.journey.id", journeyID)
}
