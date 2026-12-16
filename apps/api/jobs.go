package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var workflowFiles = map[string]string{
	"TEXT_TO_IMAGE":  "keyframe-checkpoint-t2i",
	"IMAGE_TO_VIDEO": "wan22-ti2v-5b-i2v",
}

type Output struct {
	ID       string `json:"id"`
	MimeType string `json:"mimeType"`
}

type Job struct {
	ID           string          `json:"id"`
	Kind         string          `json:"kind"`
	Status       string          `json:"status"`
	Progress     int             `json:"progress"`
	Params       json.RawMessage `json:"params"`
	ErrorCode    *string         `json:"errorCode"`
	ErrorMessage *string         `json:"errorMessage"`
	ActualMicros *string         `json:"actualMicros"`
	CreatedAt    time.Time       `json:"createdAt"`
	FinishedAt   *time.Time      `json:"finishedAt"`
	Cancelling   bool            `json:"cancelling"`
	Outputs      []Output        `json:"outputs"`
}

const jobColumns = `j."id", j."kind"::text, j."status"::text, j."progress", j."params", j."errorCode",
	j."errorMessage", j."actualMicros", j."createdAt", j."finishedAt",
	j."cancelRequestedAt" IS NOT NULL AND j."status" IN ('SUBMITTED','RUNNING'),
	COALESCE((SELECT json_agg(json_build_object('id', a."id", 'mimeType', a."mimeType") ORDER BY a."createdAt")
		FROM "Asset" a WHERE a."jobId" = j."id"), '[]')`

func scanJob(row pgx.Row) (Job, error) {
	var j Job
	var micros *int64
	var outputs []byte
	err := row.Scan(&j.ID, &j.Kind, &j.Status, &j.Progress, &j.Params, &j.ErrorCode, &j.ErrorMessage,
		&micros, &j.CreatedAt, &j.FinishedAt, &j.Cancelling, &outputs)
	if errors.Is(err, pgx.ErrNoRows) {
		return j, notFound
	}
	if err != nil {
		return j, err
	}
	if micros != nil {
		v := strconv.FormatInt(*micros, 10)
		j.ActualMicros = &v
	}
	return j, json.Unmarshal(outputs, &j.Outputs)
}

func (s *Server) job(ctx context.Context, id string) (Job, error) {
	if _, err := uuid.Parse(id); err != nil {
		return Job{}, notFound
	}
	return scanJob(s.db.QueryRow(ctx, `SELECT `+jobColumns+` FROM "GenerationJob" j WHERE j."id" = $1`, id))
}

// addOutbox must run in the same transaction as the state change it announces.
func addOutbox(ctx context.Context, tx pgx.Tx, queue, name, dedupeKey string, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx,
		`INSERT INTO "OutboxEvent" ("id", "queue", "jobName", "payload", "dedupeKey")
		 VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("dedupeKey") DO NOTHING`,
		uuid.NewString(), queue, name, body, dedupeKey)
	return err
}

// insertJob writes a queued job and its queue message inside the caller's transaction.
func (s *Server) insertJob(ctx context.Context, tx pgx.Tx, kind string, params GenerationParams, key string, scene, gpu *string) (string, error) {
	name := workflowFiles[kind]
	workflow, err := os.ReadFile(filepath.Join(s.cfg.WorkflowsDir, name+".json"))
	if err != nil {
		return "", err
	}
	wfHash := sha256.Sum256(workflow)
	stored, err := json.Marshal(params)
	if err != nil {
		return "", err
	}
	id := uuid.NewString()
	keyHash := sha256.Sum256([]byte(key))
	if _, err := tx.Exec(ctx,
		`INSERT INTO "GenerationJob" ("id", "idempotencyKey", "kind", "provider", "workflowName", "workflowHash", "params", "estimateMicros", "sceneId", "gpuType")
		 VALUES ($1, $2, $3::text::"GenerationKind", 'COMFYUI', $4, $5, $6, 0, $7, $8)`,
		id, "api-"+hex.EncodeToString(keyHash[:]), kind, name, hex.EncodeToString(wfHash[:]), stored, scene, gpu); err != nil {
		return "", err
	}
	return id, addOutbox(ctx, tx, "gpu", "generate", "generate-"+id, map[string]string{"jobId": id})
}

func (s *Server) createJob(w http.ResponseWriter, r *http.Request, u User) error {
	key := r.Header.Get("Idempotency-Key")
	if len(key) < 8 || len(key) > 128 {
		return invalid("Idempotency-Key header (8 to 128 characters) is required")
	}
	var body struct {
		Kind    string          `json:"kind"`
		Params  json.RawMessage `json:"params"`
		GPUType string          `json:"gpuType"`
	}
	if err := decode(w, r, &body); err != nil {
		return err
	}
	if body.Kind == "TEXT_TO_IMAGE" {
		var m map[string]any
		if json.Unmarshal(body.Params, &m) == nil && m["checkpoint"] == nil {
			m["checkpoint"] = s.cfg.Checkpoint
			body.Params, _ = json.Marshal(m)
		}
	}
	params, err := parseSpec(body.Kind, body.Params)
	if err != nil {
		return invalid(err.Error())
	}
	if params.InputImageKey != "" {
		path, err := s.storagePath(params.InputImageKey)
		if err != nil {
			return invalid("inputImageKey is not valid")
		}
		if _, err := os.Stat(path); err != nil {
			return invalid("inputImageKey does not name an uploaded image")
		}
	}
	stored, err := json.Marshal(params)
	if err != nil {
		return err
	}
	gpu, err := s.gpuChoice(body.GPUType)
	if err != nil {
		return err
	}
	reqHash := sha256.Sum256(append([]byte(body.Kind+"\n"+body.GPUType+"\n"), stored...))
	requestHash := hex.EncodeToString(reqHash[:])
	recordKey := "job:" + u.ID + ":" + key

	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	// Two requests with the same key must not both create a job.
	if _, err := tx.Exec(r.Context(), `SELECT pg_advisory_xact_lock(hashtext($1))`, recordKey); err != nil {
		return err
	}
	var previousHash string
	var previous []byte
	err = tx.QueryRow(r.Context(),
		`SELECT "requestHash", "response" FROM "IdempotencyRecord" WHERE "key" = $1`, recordKey).
		Scan(&previousHash, &previous)
	if err == nil {
		if previousHash != requestHash {
			return fail(409, "IDEMPOTENCY_MISMATCH", "this key was used with a different request")
		}
		writeJSON(w, 202, json.RawMessage(previous))
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	id, err := s.insertJob(r.Context(), tx, body.Kind, params, recordKey, nil, gpu)
	if err != nil {
		return err
	}
	response, _ := json.Marshal(map[string]string{"operationId": id, "status": "QUEUED"})
	if _, err := tx.Exec(r.Context(),
		`INSERT INTO "IdempotencyRecord" ("key", "requestHash", "statusCode", "response") VALUES ($1, $2, 202, $3)`,
		recordKey, requestHash, response); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	writeJSON(w, 202, json.RawMessage(response))
	return nil
}

func (s *Server) listJobs(w http.ResponseWriter, r *http.Request, _ User) error {
	limit := 30
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 && v <= 100 {
		limit = v
	}
	var cursor *string
	if c := r.URL.Query().Get("cursor"); c != "" {
		if _, err := uuid.Parse(c); err != nil {
			return invalid("bad cursor")
		}
		cursor = &c
	}
	rows, err := s.db.Query(r.Context(),
		`SELECT `+jobColumns+` FROM "GenerationJob" j
		 WHERE $1::uuid IS NULL OR (j."createdAt", j."id") < (SELECT "createdAt", "id" FROM "GenerationJob" WHERE "id" = $1::uuid)
		 ORDER BY j."createdAt" DESC, j."id" DESC LIMIT $2`, cursor, limit+1)
	if err != nil {
		return err
	}
	defer rows.Close()
	items := []Job{}
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return err
		}
		items = append(items, j)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var next *string
	if len(items) > limit {
		items = items[:limit]
		next = &items[limit-1].ID
	}
	writeJSON(w, 200, map[string]any{"items": items, "nextCursor": next})
	return nil
}

func (s *Server) getJob(w http.ResponseWriter, r *http.Request, _ User) error {
	j, err := s.job(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	writeJSON(w, 200, j)
	return nil
}

var wrongState = fail(409, "INVALID_STATE", "the job cannot do that in its current state")

// cancelJob ends a queued job at once; a job already on the pod is flagged for the worker.
func (s *Server) cancelJob(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := s.job(r.Context(), id); err != nil {
		return err
	}
	now := time.Now().UTC()
	tag, err := s.db.Exec(r.Context(),
		`UPDATE "GenerationJob" SET "status" = 'CANCELLED', "finishedAt" = $2, "cancelRequestedAt" = $2
		 WHERE "id" = $1 AND "status" IN ('QUEUED','WAITING_BUDGET')`, id, now)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		tag, err = s.db.Exec(r.Context(),
			`UPDATE "GenerationJob" SET "cancelRequestedAt" = $2 WHERE "id" = $1 AND "status" IN ('SUBMITTED','RUNNING')`, id, now)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return wrongState
		}
	}
	return s.getJob(w, r, User{})
}

func (s *Server) retryJob(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := s.job(r.Context(), id); err != nil {
		return err
	}
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	tag, err := tx.Exec(r.Context(),
		`UPDATE "GenerationJob" SET "status" = 'QUEUED', "externalId" = NULL, "sessionId" = NULL, "progress" = 0,
		 "errorCode" = NULL, "errorMessage" = NULL, "cancelRequestedAt" = NULL, "finishedAt" = NULL
		 WHERE "id" = $1 AND "status" IN ('FAILED','CANCELLED')`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return wrongState
	}
	if err := addOutbox(r.Context(), tx, "gpu", "generate", "generate-"+id+"-retry-"+uuid.NewString(),
		map[string]string{"jobId": id}); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	return s.getJob(w, r, User{})
}
