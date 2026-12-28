# syntax=docker/dockerfile:1.7

ARG GO_IMAGE=golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff

FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
ARG TARGETARCH
ARG TARGETOS
WORKDIR /src/apps/api

COPY --from=api_source go.mod go.sum ./
COPY --from=protocol_source . /src/features/media/sfu/protocol/
COPY --from=api_source . ./
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-api ./cmd

RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-migrate ./cmd/migrate

RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-sfu-window-controller ./cmd/sfu-window-controller

# Operators run these two by hand on the server. Nothing starts them: docs/operators/recording-tools-on-the-server.md.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-recording-recover ./cmd/recording-recover

RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-recording-transcription-rearm ./cmd/recording-transcription-rearm

COPY images/healthcheck/main.go /healthcheck/main.go
RUN CGO_ENABLED=0 GOARCH=$TARGETARCH GOOS=$TARGETOS \
    go build -trimpath -ldflags='-s -w' -o /out/chalk-healthcheck /healthcheck/main.go

FROM scratch
ARG RELEASE_ID
ARG SOURCE_REVISION
LABEL org.opencontainers.image.description="Chalk control-plane API" \
      org.opencontainers.image.revision=$SOURCE_REVISION \
      org.opencontainers.image.source="https://github.com/q9labs/chalk" \
      org.opencontainers.image.title="chalk-api" \
      org.opencontainers.image.version=$RELEASE_ID

COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/chalk-api /usr/local/bin/chalk-api
COPY --from=build /out/chalk-migrate /usr/local/bin/chalk-migrate
COPY --from=build /out/chalk-sfu-window-controller /usr/local/bin/chalk-sfu-window-controller
COPY --from=build /out/chalk-healthcheck /usr/local/bin/chalk-healthcheck
COPY --from=build /out/chalk-recording-recover /usr/local/bin/chalk-recording-recover
COPY --from=build /out/chalk-recording-transcription-rearm /usr/local/bin/chalk-recording-transcription-rearm

USER 65532:65532
EXPOSE 8080 8443
ENTRYPOINT ["/usr/local/bin/chalk-api"]
