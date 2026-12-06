package observability

import (
	"context"
	"log/slog"
	"reflect"
)

// plainValuesHandler hands the OTLP log bridge plain values. The bridge has no case for a named
// type such as recordingpipeline.JobState, so it exports one as the text
// "unhandled: (recordingpipeline.JobState) terminal_failure", while the JSON handler writes
// "terminal_failure". This handler turns a value whose underlying kind is a string, bool, integer
// or float into that primitive before the bridge sees it, so both outputs carry the same value.
type plainValuesHandler struct {
	next slog.Handler
}

func (h plainValuesHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h plainValuesHandler) Handle(ctx context.Context, record slog.Record) error {
	plain := slog.NewRecord(record.Time, record.Level, record.Message, record.PC)
	record.Attrs(func(attr slog.Attr) bool {
		plain.AddAttrs(plainAttr(attr))
		return true
	})
	return h.next.Handle(ctx, plain)
}

func (h plainValuesHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	plain := make([]slog.Attr, len(attrs))
	for index, attr := range attrs {
		plain[index] = plainAttr(attr)
	}
	return plainValuesHandler{next: h.next.WithAttrs(plain)}
}

func (h plainValuesHandler) WithGroup(name string) slog.Handler {
	return plainValuesHandler{next: h.next.WithGroup(name)}
}

func plainAttr(attr slog.Attr) slog.Attr {
	return slog.Attr{Key: attr.Key, Value: plainValue(attr.Value)}
}

func plainValue(value slog.Value) slog.Value {
	switch value.Kind() {
	case slog.KindLogValuer:
		return plainValue(value.Resolve())
	case slog.KindGroup:
		group := value.Group()
		plain := make([]slog.Attr, len(group))
		for index, attr := range group {
			plain[index] = plainAttr(attr)
		}
		return slog.GroupValue(plain...)
	case slog.KindAny:
	default:
		return value
	}
	reflected := reflect.ValueOf(value.Any())
	switch reflected.Kind() {
	case reflect.String:
		return slog.StringValue(reflected.String())
	case reflect.Bool:
		return slog.BoolValue(reflected.Bool())
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return slog.Int64Value(reflected.Int())
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return slog.Uint64Value(reflected.Uint())
	case reflect.Float32, reflect.Float64:
		return slog.Float64Value(reflected.Float())
	default:
		return value
	}
}
