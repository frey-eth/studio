FROM golang:1.26-alpine AS build
WORKDIR /src
COPY apps/api/go.mod apps/api/go.sum ./
RUN go mod download
COPY apps/api/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /api .

FROM alpine:3.22
RUN adduser -D -u 1000 app && mkdir -p /data/storage && chown app /data/storage
COPY --from=build /api /usr/local/bin/api
# The API records the hash of the same workflow files the worker submits.
COPY packages/providers/workflows /app/workflows
ENV WORKFLOWS_DIR=/app/workflows STORAGE_LOCAL_DIR=/data/storage API_LISTEN=0.0.0.0:8080
USER app
EXPOSE 8080
ENTRYPOINT ["api"]
