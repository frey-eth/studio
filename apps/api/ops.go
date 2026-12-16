package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const maxUpload = 20 << 20

func (s *Server) storagePath(key string) (string, error) {
	root, err := filepath.Abs(s.cfg.StorageDir)
	if err != nil {
		return "", err
	}
	full := filepath.Join(root, filepath.FromSlash(key))
	if !strings.HasPrefix(full, root+string(filepath.Separator)) {
		return "", errors.New("key escapes the storage directory")
	}
	return full, nil
}

// upload stores a PNG keyframe under its content hash.
func (s *Server) upload(w http.ResponseWriter, r *http.Request, _ User) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxUpload)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	if http.DetectContentType(data) != "image/png" {
		return invalid("the body must be a PNG image")
	}
	sum := sha256.Sum256(data)
	key := "inputs/" + hex.EncodeToString(sum[:]) + ".png"
	path, err := s.storagePath(key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	if err := os.WriteFile(path, data, 0o640); err != nil {
		return err
	}
	writeJSON(w, 201, map[string]string{"key": key})
	return nil
}

func (s *Server) assetContent(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var key, mime string
	err := s.db.QueryRow(r.Context(), `SELECT "r2Key", "mimeType" FROM "Asset" WHERE "id" = $1`, id).Scan(&key, &mime)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	path, err := s.storagePath(key)
	if err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return notFound
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	w.Header().Set("content-type", mime)
	w.Header().Set("x-content-type-options", "nosniff")
	w.Header().Set("cache-control", "private, max-age=3600")
	// ServeContent handles Range requests, which video players need.
	http.ServeContent(w, r, filepath.Base(path), info.ModTime(), file)
	return nil
}

func (s *Server) month(r *http.Request) (string, error) {
	m := r.URL.Query().Get("month")
	if m == "" {
		m = time.Now().UTC().Format("2006-01")
	}
	if _, err := time.Parse("2006-01", m); err != nil {
		return "", invalid("month must be YYYY-MM")
	}
	return m, nil
}

func (s *Server) getBudget(w http.ResponseWriter, r *http.Request, _ User) error {
	month, err := s.month(r)
	if err != nil {
		return err
	}
	limit := int64(math.Round(s.cfg.GPULimitUSD * 1e6))
	var spent, reserved int64
	err = s.db.QueryRow(r.Context(),
		`SELECT "limitMicros", "spentMicros", "reservedMicros" FROM "BudgetPeriod" WHERE "category" = 'GPU' AND "month" = $1`,
		s.cfg.LedgerPrefix+month).Scan(&limit, &spent, &reserved)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	writeJSON(w, 200, map[string]any{
		"month": month, "simulated": s.cfg.LedgerPrefix != "",
		"limitMicros":    strconv.FormatInt(limit, 10),
		"spentMicros":    strconv.FormatInt(spent, 10),
		"reservedMicros": strconv.FormatInt(reserved, 10),
	})
	return nil
}

// putBudget can only tighten this month's limit: the worker resets it to the configured
// value before each session, so the configured value is the hard upper bound.
func (s *Server) putBudget(w http.ResponseWriter, r *http.Request, _ User) error {
	return fail(409, "INVALID_STATE", fmt.Sprintf(
		"the GPU limit is set by GPU_BUDGET_LIMIT_USD (now $%.2f, never above $%d); change it in the server configuration",
		s.cfg.GPULimitUSD, budgetCeilingUSD))
}

type Session struct {
	ID           string     `json:"id"`
	Status       string     `json:"status"`
	GPUType      string     `json:"gpuType"`
	HourlyMicros string     `json:"hourlyRateMicros"`
	ActualMicros *string    `json:"actualMicros"`
	StopAt       time.Time  `json:"stopAt"`
	CreatedAt    time.Time  `json:"createdAt"`
	EndedAt      *time.Time `json:"endedAt"`
}

func (s *Server) listSessions(w http.ResponseWriter, r *http.Request, _ User) error {
	rows, err := s.db.Query(r.Context(),
		`SELECT "id", "status"::text, "gpuType", "hourlyRateMicros", "actualMicros", "stopAt", "createdAt", "endedAt"
		 FROM "GpuSession" ORDER BY "createdAt" DESC LIMIT 20`)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []Session{}
	for rows.Next() {
		var v Session
		var rate int64
		var actual *int64
		if err := rows.Scan(&v.ID, &v.Status, &v.GPUType, &rate, &actual, &v.StopAt, &v.CreatedAt, &v.EndedAt); err != nil {
			return err
		}
		v.HourlyMicros = strconv.FormatInt(rate, 10)
		if actual != nil {
			a := strconv.FormatInt(*actual, 10)
			v.ActualMicros = &a
		}
		items = append(items, v)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

// stopSession asks the worker to terminate the pod: only the worker holds cloud credentials.
func (s *Server) stopSession(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	var status string
	err = tx.QueryRow(r.Context(), `SELECT "status"::text FROM "GpuSession" WHERE "id" = $1`, id).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if status == "CLOSED" {
		return fail(409, "INVALID_STATE", "the session is already closed")
	}
	if err := addOutbox(r.Context(), tx, "maintenance", "stop-session", "stop-"+id+"-"+uuid.NewString(),
		map[string]string{"sessionId": id}); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	writeJSON(w, 202, map[string]string{"operationId": id, "status": "STOPPING"})
	return nil
}

// events streams EventLog rows as server-sent events. Last-Event-ID resumes a dropped stream.
func (s *Server) events(w http.ResponseWriter, r *http.Request, _ User) error {
	flusher, ok := w.(http.Flusher)
	if !ok {
		return errors.New("streaming unsupported")
	}
	ctx := r.Context()
	last, err := strconv.ParseInt(r.Header.Get("Last-Event-ID"), 10, 64)
	if err != nil {
		if err := s.db.QueryRow(ctx, `SELECT COALESCE(MAX("id"), 0) FROM "EventLog"`).Scan(&last); err != nil {
			return err
		}
	}
	w.Header().Set("content-type", "text/event-stream")
	w.Header().Set("cache-control", "no-cache, no-transform")
	w.Header().Set("x-accel-buffering", "no")
	fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for beats := 1; ; beats++ {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
		// Re-check the login so a revoked session stops receiving events.
		if beats%30 == 0 {
			if _, err := s.authenticate(r); err != nil {
				return nil
			}
			fmt.Fprint(w, ": keep-alive\n\n")
			flusher.Flush()
		}
		rows, err := s.db.Query(ctx,
			`SELECT "id", "type", "payload" FROM "EventLog" WHERE "id" > $1 ORDER BY "id" LIMIT 100`, last)
		if err != nil {
			return nil
		}
		wrote := false
		for rows.Next() {
			var id int64
			var kind string
			var payload json.RawMessage
			if rows.Scan(&id, &kind, &payload) != nil {
				break
			}
			fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", id, kind, payload)
			last, wrote = id, true
		}
		rows.Close()
		if wrote {
			flusher.Flush()
		}
	}
}
