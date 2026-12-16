package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func text(value string, min, max int) bool {
	n := len([]rune(strings.TrimSpace(value)))
	return n >= min && n <= max
}

// query returns rows as one JSON array, built by Postgres.
func (s *Server) query(ctx context.Context, sql string, args ...any) (json.RawMessage, error) {
	var out []byte
	err := s.db.QueryRow(ctx, `SELECT COALESCE(json_agg(row_to_json(t)), '[]') FROM (`+sql+`) t`, args...).Scan(&out)
	return out, err
}

func (s *Server) listBrandKits(w http.ResponseWriter, r *http.Request, _ User) error {
	items, err := s.query(r.Context(), `SELECT DISTINCT ON ("name") "id", "name", "version", "language", "voiceGuide", "bannedPhrases"
		FROM "BrandKit" ORDER BY "name", "version" DESC`)
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

// createBrandKit never edits in place: saving an existing name adds a new version.
func (s *Server) createBrandKit(w http.ResponseWriter, r *http.Request, _ User) error {
	var b struct {
		Name          string   `json:"name"`
		Language      string   `json:"language"`
		VoiceGuide    string   `json:"voiceGuide"`
		BannedPhrases []string `json:"bannedPhrases"`
	}
	if err := decode(w, r, &b); err != nil {
		return err
	}
	if !text(b.Name, 1, 80) || !text(b.Language, 2, 20) || !text(b.VoiceGuide, 10, 8000) || len(b.BannedPhrases) > 100 {
		return invalid("name, language and a description of at least 10 characters are required")
	}
	banned := []string{}
	for _, p := range b.BannedPhrases {
		if p = strings.TrimSpace(p); p != "" {
			banned = append(banned, p)
		}
	}
	id := uuid.NewString()
	if _, err := s.db.Exec(r.Context(),
		`INSERT INTO "BrandKit" ("id", "name", "version", "language", "voiceGuide", "bannedPhrases", "palette")
		 SELECT $1, $2::text, COALESCE(MAX("version"), 0) + 1, $3, $4, $5, '{}' FROM "BrandKit" WHERE "name" = $2::text`,
		id, strings.TrimSpace(b.Name), strings.TrimSpace(b.Language), b.VoiceGuide, banned); err != nil {
		return err
	}
	writeJSON(w, 201, map[string]string{"id": id})
	return nil
}

type Brief struct {
	Goal        string   `json:"goal"`
	Audience    string   `json:"audience"`
	KeyMessage  string   `json:"keyMessage"`
	CTA         string   `json:"callToAction"`
	DurationSec int      `json:"durationSec"`
	Constraints []string `json:"constraints"`
}

// valid mirrors CampaignBrief in packages/contracts.
func (b *Brief) valid() bool {
	if b.Constraints == nil {
		b.Constraints = []string{}
	}
	for _, c := range b.Constraints {
		if len([]rune(c)) > 200 {
			return false
		}
	}
	return text(b.Goal, 10, 1000) && text(b.Audience, 5, 1000) && len([]rune(b.KeyMessage)) <= 500 &&
		len([]rune(b.CTA)) <= 120 && b.DurationSec >= 10 && b.DurationSec <= 40 && len(b.Constraints) <= 20
}

var objectives = map[string]bool{"BRAND_AWARENESS": true, "USER_ACQUISITION": true, "EXPERT_ACQUISITION": true}

func (s *Server) createCampaign(w http.ResponseWriter, r *http.Request, _ User) error {
	var b struct {
		Name       string `json:"name"`
		BrandKitID string `json:"brandKitId"`
		Objective  string `json:"objective"`
		Brief      Brief  `json:"brief"`
	}
	if err := decode(w, r, &b); err != nil {
		return err
	}
	if !text(b.Name, 1, 120) || !objectives[b.Objective] || !b.Brief.valid() {
		return invalid("check the name, objective and brief (goal 10+, audience 5+ characters, 10 to 40 seconds)")
	}
	if _, err := uuid.Parse(b.BrandKitID); err != nil {
		return invalid("brandKitId is required")
	}
	brief, _ := json.Marshal(b.Brief)
	id := uuid.NewString()
	tag, err := s.db.Exec(r.Context(),
		`INSERT INTO "Campaign" ("id", "brandKitId", "name", "objective", "brief", "updatedAt")
		 SELECT $1, "id", $3, $4::text::"Objective", $5, $6 FROM "BrandKit" WHERE "id" = $2`,
		id, b.BrandKitID, strings.TrimSpace(b.Name), b.Objective, brief, time.Now().UTC())
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return invalid("brand kit not found")
	}
	writeJSON(w, 201, map[string]string{"id": id})
	return nil
}

func (s *Server) listCampaigns(w http.ResponseWriter, r *http.Request, _ User) error {
	items, err := s.query(r.Context(), `SELECT "id", "name", "objective"::text, "status"::text, "createdAt"
		FROM "Campaign" ORDER BY "createdAt" DESC LIMIT 100`)
	if err != nil {
		return err
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

func (s *Server) getCampaign(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var out []byte
	err := s.db.QueryRow(r.Context(), `SELECT json_build_object(
		'id', c."id", 'name', c."name", 'objective', c."objective", 'status', c."status", 'brief', c."brief",
		'concepts', COALESCE((SELECT json_agg(json_build_object('id', k."id", 'position', k."position", 'status', k."status", 'content', k."content") ORDER BY k."position")
			FROM "Concept" k WHERE k."campaignId" = c."id" AND k."batch" = (SELECT MAX("batch") FROM "Concept" WHERE "campaignId" = c."id")), '[]'),
		'research', (SELECT "content" FROM "ResearchReport" WHERE "campaignId" = c."id" ORDER BY "createdAt" DESC LIMIT 1),
		'run', (SELECT json_build_object('status', a."status", 'error', a."error") FROM "AgentRun" a
			WHERE a."campaignId" = c."id" AND a."agent" = 'CREATIVE_DIRECTOR' ORDER BY a."createdAt" DESC LIMIT 1),
		'costMicros', (SELECT COALESCE(SUM("amountMicros"), 0)::text FROM "CostEntry" WHERE "campaignId" = c."id"))
		FROM "Campaign" c WHERE c."id" = $1`, id).Scan(&out)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	writeJSON(w, 200, json.RawMessage(out))
	return nil
}

// generateConcepts queues one paid run. The campaign row lock stops a double click paying twice.
func (s *Server) generateConcepts(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	var found string
	err = tx.QueryRow(r.Context(), `SELECT "id" FROM "Campaign" WHERE "id" = $1 FOR UPDATE`, id).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	var active int
	if err := tx.QueryRow(r.Context(),
		`SELECT count(*) FROM "AgentRun" WHERE "campaignId" = $1 AND "status" IN ('QUEUED','RUNNING')`, id).Scan(&active); err != nil {
		return err
	}
	if active > 0 {
		return fail(409, "INVALID_STATE", "a run is already in progress")
	}
	run := uuid.NewString()
	if _, err := tx.Exec(r.Context(),
		`INSERT INTO "AgentRun" ("id", "campaignId", "agent", "model", "promptVersion", "input")
		 VALUES ($1, $2, 'CREATIVE_DIRECTOR', '', 'concepts-v1', '{}')`, run, id); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Campaign" SET "status" = 'RESEARCHING', "updatedAt" = $2 WHERE "id" = $1`, id, time.Now().UTC()); err != nil {
		return err
	}
	if err := addOutbox(r.Context(), tx, "llm", "concepts", "concepts-"+run, map[string]string{"runId": run}); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	writeJSON(w, 202, map[string]string{"operationId": run, "status": "QUEUED"})
	return nil
}

func (s *Server) selectConcept(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	var campaign string
	err = tx.QueryRow(r.Context(), `SELECT "campaignId" FROM "Concept" WHERE "id" = $1`, id).Scan(&campaign)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Campaign" SET "status" = 'CONCEPT_SELECTED', "updatedAt" = $2 WHERE "id" = $1`, campaign, time.Now().UTC()); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Concept" SET "status" = 'PROPOSED' WHERE "campaignId" = $1 AND "status" = 'SELECTED'`, campaign); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Concept" SET "status" = 'SELECTED' WHERE "id" = $1`, id); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
