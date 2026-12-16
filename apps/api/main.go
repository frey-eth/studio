// Command api serves the Yelio Video Factory HTTP API.
//
//	api                                   serve
//	api create-user <email> <ROLE>        password read from YELIO_PASSWORD
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func newServer(ctx context.Context, cfg Config, log *slog.Logger) (*Server, error) {
	poolConfig, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, errors.New("DATABASE_URL is not valid")
	}
	// Prisma stores UTC in "timestamp without time zone" columns.
	poolConfig.ConnConfig.RuntimeParams["timezone"] = "UTC"
	db, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, err
	}
	return &Server{cfg: cfg, db: db, log: log, limiter: newLimiter()}, nil
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	server, err := newServer(ctx, cfg, log)
	if err != nil {
		return err
	}
	defer server.db.Close()

	if len(os.Args) > 1 {
		if os.Args[1] != "create-user" || len(os.Args) != 4 {
			return errors.New("usage: api create-user <email> <ADMIN|EDITOR|APPROVER> (password in YELIO_PASSWORD)")
		}
		return createUser(ctx, server, os.Args[2], os.Getenv("YELIO_PASSWORD"), os.Args[3])
	}

	// No write timeout: the event stream and video downloads are long-lived.
	httpServer := &http.Server{Addr: cfg.Listen, Handler: server.routes(), ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 60 * time.Second, IdleTimeout: 2 * time.Minute}
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdown)
	}()
	log.Info("api listening", "address", cfg.Listen)
	if err := httpServer.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
