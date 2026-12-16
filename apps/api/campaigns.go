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
			WHERE a."campaignId" = c."id" AND a."agent" IN ('CREATIVE_DIRECTOR','STORYBOARD_ARTIST') ORDER BY a."createdAt" DESC LIMIT 1),
		'scenes', COALESCE((SELECT json_agg(json_build_object('id', n."id", 'position', n."position", 'keyframePrompt', n."keyframePrompt",
				'motionPrompt', n."motionPrompt", 'voiceLine', n."voiceLine", 'durationMs', n."durationMs",
				'imageId', n."keyframeAssetId", 'videoId', n."selectedAssetId",
				'imageJob', (SELECT json_build_object('id', j."id", 'status', j."status", 'progress', j."progress", 'error', j."errorMessage")
					FROM "GenerationJob" j WHERE j."sceneId" = n."id" AND j."kind" = 'TEXT_TO_IMAGE' ORDER BY j."createdAt" DESC LIMIT 1),
				'videoJob', (SELECT json_build_object('id', j."id", 'status', j."status", 'progress', j."progress", 'error', j."errorMessage")
					FROM "GenerationJob" j WHERE j."sceneId" = n."id" AND j."kind" = 'IMAGE_TO_VIDEO' ORDER BY j."createdAt" DESC LIMIT 1)
			) ORDER BY n."position")
			FROM "Scene" n WHERE n."storyboardId" = (SELECT b."id" FROM "Storyboard" b
				JOIN "Script" sc ON sc."id" = b."scriptId" JOIN "Concept" k ON k."id" = sc."conceptId"
				WHERE k."campaignId" = c."id" AND k."status" = 'SELECTED' ORDER BY b."createdAt" DESC LIMIT 1)), '[]'),
		'render', (SELECT json_build_object('id', r."id", 'status', r."status", 'version', r."version", 'outputId', r."outputAssetId",
				'storyboardId', r."storyboardId", 'assetIds', (SELECT json_agg(x->>'assetId') FROM json_array_elements(r."spec"::json->'scenes') x),
				'error', r."spec"->>'error',
				'qa', (SELECT json_build_object('verdict', q."verdict", 'checks', q."checks") FROM "QaReport" q WHERE q."renderId" = r."id" ORDER BY q."createdAt" DESC LIMIT 1))
			FROM "Render" r WHERE r."campaignId" = c."id" ORDER BY r."createdAt" DESC LIMIT 1),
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

// queueRun queues one paid agent run. The campaign row lock stops a double click paying twice.
func (s *Server) queueRun(w http.ResponseWriter, r *http.Request, campaign, agent string, input map[string]string) error {
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	var found string
	err = tx.QueryRow(r.Context(), `SELECT "id" FROM "Campaign" WHERE "id" = $1 FOR UPDATE`, campaign).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	var active int
	if err := tx.QueryRow(r.Context(),
		`SELECT count(*) FROM "AgentRun" WHERE "campaignId" = $1 AND "status" IN ('QUEUED','RUNNING')`, campaign).Scan(&active); err != nil {
		return err
	}
	if active > 0 {
		return fail(409, "INVALID_STATE", "a run is already in progress")
	}
	run := uuid.NewString()
	body, _ := json.Marshal(input)
	if _, err := tx.Exec(r.Context(),
		`INSERT INTO "AgentRun" ("id", "campaignId", "agent", "model", "promptVersion", "input")
		 VALUES ($1, $2, $3::text::"AgentType", '', 'v1', $4)`, run, campaign, agent, body); err != nil {
		return err
	}
	if agent == "CREATIVE_DIRECTOR" {
		if _, err := tx.Exec(r.Context(), `UPDATE "Campaign" SET "status" = 'RESEARCHING', "updatedAt" = $2 WHERE "id" = $1`, campaign, time.Now().UTC()); err != nil {
			return err
		}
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

func (s *Server) generateConcepts(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	return s.queueRun(w, r, id, "CREATIVE_DIRECTOR", map[string]string{})
}

func (s *Server) generateStoryboard(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var campaign, status string
	err := s.db.QueryRow(r.Context(), `SELECT "campaignId", "status"::text FROM "Concept" WHERE "id" = $1`, id).Scan(&campaign, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if status != "SELECTED" {
		return fail(409, "INVALID_STATE", "select the concept first")
	}
	return s.queueRun(w, r, campaign, "STORYBOARD_ARTIST", map[string]string{"conceptId": id})
}

// The same list as the worker's brand guard (apps/worker/src/agents.ts).
var alwaysBanned = []string{"dating", "matchmaking", "hẹn hò", "mai mối", "tìm người yêu"}

// updateScene lets a person rewrite a scene; the brand guard still applies.
func (s *Server) updateScene(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var b struct {
		KeyframePrompt string `json:"keyframePrompt"`
		MotionPrompt   string `json:"motionPrompt"`
		VoiceLine      string `json:"voiceLine"`
		DurationMs     int    `json:"durationMs"`
	}
	if err := decode(w, r, &b); err != nil {
		return err
	}
	scene := sceneInput{b.KeyframePrompt, b.MotionPrompt, b.VoiceLine, b.DurationMs}
	if !scene.valid() {
		return invalid("prompts are required and a scene lasts 1 to 5 seconds")
	}
	var banned []string
	err := s.db.QueryRow(r.Context(), `SELECT k."bannedPhrases" FROM "Scene" n
		JOIN "Storyboard" b ON b."id" = n."storyboardId" JOIN "Script" sc ON sc."id" = b."scriptId"
		JOIN "Concept" co ON co."id" = sc."conceptId" JOIN "Campaign" c ON c."id" = co."campaignId"
		JOIN "BrandKit" k ON k."id" = c."brandKitId" WHERE n."id" = $1`, id).Scan(&banned)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if err := checkBrand(banned, scene); err != nil {
		return err
	}
	voice := optional(b.VoiceLine)
	if _, err := s.db.Exec(r.Context(),
		`UPDATE "Scene" SET "keyframePrompt" = $2, "motionPrompt" = $3, "voiceLine" = $4, "durationMs" = $5 WHERE "id" = $1`,
		id, b.KeyframePrompt, b.MotionPrompt, voice, b.DurationMs); err != nil {
		return err
	}
	w.WriteHeader(204)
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
