package main

// The production line after the storyboard: a picture and a clip per scene, the final
// cut, and the human decision on it.

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Community Cloud list prices, shown only as a guide. The worker reserves budget with
// the live price.
var gpuPrices = map[string]float64{
	"NVIDIA GeForce RTX 3090": 0.22, "NVIDIA GeForce RTX 3090 Ti": 0.27, "NVIDIA GeForce RTX 4090": 0.34,
	"NVIDIA GeForce RTX 5090": 0.69, "NVIDIA L40": 0.69, "NVIDIA RTX 6000 Ada Generation": 0.74, "NVIDIA L40S": 0.79,
}

func (s *Server) listGPUTypes(w http.ResponseWriter, _ *http.Request, _ User) error {
	items := []map[string]any{}
	for _, id := range s.cfg.GPUTypes {
		item := map[string]any{"id": id}
		if price, ok := gpuPrices[id]; ok {
			item["approxHourlyUsd"] = price
		}
		items = append(items, item)
	}
	writeJSON(w, 200, map[string]any{"items": items})
	return nil
}

// gpuChoice turns "" into NULL and refuses types the owner has not allowed.
func (s *Server) gpuChoice(value string) (*string, error) {
	if value == "" {
		return nil, nil
	}
	if !slices.Contains(s.cfg.GPUTypes, value) {
		return nil, invalid("this GPU type is not allowed")
	}
	return &value, nil
}

type sceneRow struct {
	ID, KeyframePrompt, MotionPrompt, Campaign string
	DurationMs                                 int
	KeyframeKey                                *string
}

func lockScene(ctx context.Context, tx pgx.Tx, id string) (sceneRow, error) {
	var v sceneRow
	if _, err := uuid.Parse(id); err != nil {
		return v, notFound
	}
	err := tx.QueryRow(ctx, `SELECT n."id", n."keyframePrompt", n."motionPrompt", n."durationMs", a."r2Key", co."campaignId"
		FROM "Scene" n JOIN "Storyboard" b ON b."id" = n."storyboardId" JOIN "Script" sc ON sc."id" = b."scriptId"
		JOIN "Concept" co ON co."id" = sc."conceptId" LEFT JOIN "Asset" a ON a."id" = n."keyframeAssetId"
		WHERE n."id" = $1 FOR UPDATE OF n`, id).Scan(&v.ID, &v.KeyframePrompt, &v.MotionPrompt, &v.DurationMs, &v.KeyframeKey, &v.Campaign)
	if errors.Is(err, pgx.ErrNoRows) {
		return v, notFound
	}
	return v, err
}

// frames is the clip length the model accepts (4n+1, at most 121) nearest to ms.
func frames(ms int) int {
	n := int(math.Round((float64(ms)*24/1000-1)/4))*4 + 1
	return min(max(n, 5), 121)
}

func (s *Server) sceneJob(w http.ResponseWriter, r *http.Request, kind string) error {
	var body struct {
		GPUType string `json:"gpuType"`
	}
	if err := decode(w, r, &body); err != nil {
		return err
	}
	gpu, err := s.gpuChoice(body.GPUType)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	scene, err := lockScene(r.Context(), tx, r.PathValue("id"))
	if err != nil {
		return err
	}
	var active int
	if err := tx.QueryRow(r.Context(), `SELECT count(*) FROM "GenerationJob" WHERE "sceneId" = $1 AND "kind" = $2::text::"GenerationKind"
		AND "status" IN ('QUEUED','WAITING_BUDGET','SUBMITTED','RUNNING')`, scene.ID, kind).Scan(&active); err != nil {
		return err
	}
	if active > 0 {
		return fail(409, "INVALID_STATE", "this scene is already being generated")
	}
	params := map[string]any{"seed": time.Now().UnixNano() % (1 << 31)}
	if kind == "TEXT_TO_IMAGE" {
		params["prompt"], params["checkpoint"] = scene.KeyframePrompt, s.cfg.Checkpoint
	} else {
		if scene.KeyframeKey == nil {
			return fail(409, "INVALID_STATE", "create or upload the scene picture first")
		}
		params["prompt"], params["inputImageKey"], params["lengthFrames"] = scene.MotionPrompt, *scene.KeyframeKey, frames(scene.DurationMs)
	}
	raw, _ := json.Marshal(params)
	spec, err := parseSpec(kind, raw)
	if err != nil {
		return invalid(err.Error())
	}
	id, err := s.insertJob(r.Context(), tx, kind, spec, "scene-"+uuid.NewString(), &scene.ID, gpu)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Campaign" SET "status" = 'PRODUCING', "updatedAt" = $2 WHERE "id" = $1`,
		scene.Campaign, time.Now().UTC()); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	writeJSON(w, 202, map[string]string{"operationId": id, "status": "QUEUED"})
	return nil
}

func (s *Server) sceneImage(w http.ResponseWriter, r *http.Request, _ User) error {
	return s.sceneJob(w, r, "TEXT_TO_IMAGE")
}

func (s *Server) sceneVideo(w http.ResponseWriter, r *http.Request, _ User) error {
	return s.sceneJob(w, r, "IMAGE_TO_VIDEO")
}

// useUpload makes an already uploaded picture the scene's first frame.
func (s *Server) useUpload(w http.ResponseWriter, r *http.Request, _ User) error {
	var body struct {
		Key string `json:"key"`
	}
	if err := decode(w, r, &body); err != nil {
		return err
	}
	if !inputKey.MatchString(body.Key) || !strings.HasPrefix(body.Key, "inputs/") {
		return invalid("key must name an uploaded image")
	}
	path, err := s.storagePath(body.Key)
	if err != nil {
		return invalid("key is not valid")
	}
	info, err := os.Stat(path)
	if err != nil {
		return invalid("key does not name an uploaded image")
	}
	sum := strings.TrimSuffix(strings.TrimPrefix(body.Key, "inputs/"), ".png")
	tx, err := s.db.Begin(r.Context())
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(r.Context())) }()
	scene, err := lockScene(r.Context(), tx, r.PathValue("id"))
	if err != nil {
		return err
	}
	var asset string
	if err := tx.QueryRow(r.Context(), `INSERT INTO "Asset" ("id", "kind", "r2Key", "sha256", "mimeType", "sizeBytes")
		VALUES ($1, 'KEYFRAME', $2, $3, 'image/png', $4) ON CONFLICT ("r2Key") DO UPDATE SET "r2Key" = EXCLUDED."r2Key" RETURNING "id"`,
		uuid.NewString(), body.Key, sum, info.Size()).Scan(&asset); err != nil {
		return err
	}
	if _, err := tx.Exec(r.Context(), `UPDATE "Scene" SET "keyframeAssetId" = $2, "selectedAssetId" = NULL WHERE "id" = $1`, scene.ID, asset); err != nil {
		return err
	}
	if err := tx.Commit(r.Context()); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

type sceneInput struct {
	KeyframePrompt string `json:"keyframePrompt"`
	MotionPrompt   string `json:"motionPrompt"`
	VoiceLine      string `json:"voiceLine"`
	DurationMs     int    `json:"durationMs"`
}

func (v sceneInput) valid() bool {
	return text(v.KeyframePrompt, 1, 4000) && text(v.MotionPrompt, 1, 4000) && len([]rune(v.VoiceLine)) <= 1000 &&
		v.DurationMs >= 1000 && v.DurationMs <= 5000
}

func checkBrand(banned []string, scenes ...sceneInput) error {
	var all strings.Builder
	for _, v := range scenes {
		all.WriteString(strings.ToLower(v.KeyframePrompt + "\n" + v.MotionPrompt + "\n" + v.VoiceLine + "\n"))
	}
	for _, phrase := range append(slices.Clone(banned), alwaysBanned...) {
		if phrase != "" && strings.Contains(all.String(), strings.ToLower(phrase)) {
			return fail(422, "BRAND_VIOLATION", "banned phrase: "+phrase)
		}
	}
	return nil
}

func optional(v string) *string {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return &v
}

// createStoryboard saves scenes written by a person, so production needs no language model.
func (s *Server) createStoryboard(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var body struct {
		Scenes []sceneInput `json:"scenes"`
	}
	if err := decode(w, r, &body); err != nil {
		return err
	}
	if len(body.Scenes) < 1 || len(body.Scenes) > 8 || slices.ContainsFunc(body.Scenes, func(v sceneInput) bool { return !v.valid() }) {
		return invalid("give 1 to 8 scenes, each with both prompts and 1 to 5 seconds")
	}
	ctx := r.Context()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	var banned []string
	err = tx.QueryRow(ctx, `SELECT k."bannedPhrases" FROM "Campaign" c JOIN "BrandKit" k ON k."id" = c."brandKitId"
		WHERE c."id" = $1 FOR UPDATE OF c`, id).Scan(&banned)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if err := checkBrand(banned, body.Scenes...); err != nil {
		return err
	}
	concept, script, board := uuid.NewString(), uuid.NewString(), uuid.NewString()
	steps := []struct {
		sql  string
		args []any
	}{
		{`UPDATE "Concept" SET "status" = 'PROPOSED' WHERE "campaignId" = $1 AND "status" = 'SELECTED'`, []any{id}},
		{`INSERT INTO "Concept" ("id", "campaignId", "batch", "position", "content", "status")
			SELECT $1, $2::uuid, COALESCE(MAX("batch"), 0) + 1, 1, '{"title":"Kịch bản tự viết"}', 'SELECTED' FROM "Concept" WHERE "campaignId" = $2::uuid`, []any{concept, id}},
		{`INSERT INTO "Script" ("id", "conceptId", "version", "content") VALUES ($1, $2, 1, '{}')`, []any{script, concept}},
		{`INSERT INTO "Storyboard" ("id", "scriptId", "version") VALUES ($1, $2, 1)`, []any{board, script}},
		{`UPDATE "Campaign" SET "status" = 'STORYBOARD_READY', "updatedAt" = $2 WHERE "id" = $1`, []any{id, time.Now().UTC()}},
	}
	for _, step := range steps {
		if _, err := tx.Exec(ctx, step.sql, step.args...); err != nil {
			return err
		}
	}
	for i, v := range body.Scenes {
		if _, err := tx.Exec(ctx, `INSERT INTO "Scene" ("id", "storyboardId", "position", "keyframePrompt", "motionPrompt", "voiceLine", "durationMs")
			VALUES ($1, $2, $3, $4, $5, $6, $7)`, uuid.NewString(), board, i+1, v.KeyframePrompt, v.MotionPrompt, optional(v.VoiceLine), v.DurationMs); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	writeJSON(w, 201, map[string]string{"id": board})
	return nil
}

// createRender queues the final cut of the current storyboard.
func (s *Server) createRender(w http.ResponseWriter, r *http.Request, _ User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	ctx := r.Context()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	var found string
	err = tx.QueryRow(ctx, `SELECT "id" FROM "Campaign" WHERE "id" = $1 FOR UPDATE`, id).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	var board string
	err = tx.QueryRow(ctx, `SELECT b."id" FROM "Storyboard" b JOIN "Script" sc ON sc."id" = b."scriptId"
		JOIN "Concept" k ON k."id" = sc."conceptId" WHERE k."campaignId" = $1 AND k."status" = 'SELECTED'
		ORDER BY b."createdAt" DESC LIMIT 1`, id).Scan(&board)
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(409, "INVALID_STATE", "there is no storyboard yet")
	}
	if err != nil {
		return err
	}
	var total, ready, busy int
	var spec []byte
	if err := tx.QueryRow(ctx, `SELECT count(*), count(a."id"), COALESCE(json_agg(json_build_object(
			'assetId', a."id", 'key', a."r2Key", 'durationMs', n."durationMs", 'voiceLine', n."voiceLine") ORDER BY n."position"), '[]')
		FROM "Scene" n LEFT JOIN "Asset" a ON a."id" = n."selectedAssetId" WHERE n."storyboardId" = $1`, board).Scan(&total, &ready, &spec); err != nil {
		return err
	}
	if total == 0 || ready != total {
		return fail(409, "INVALID_STATE", "every scene needs a video first")
	}
	// A cut that has been stuck for a while does not block a new one.
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM "Render" WHERE "campaignId" = $1 AND "status" IN ('QUEUED','RENDERING','QA')
		AND "createdAt" > $2`, id, time.Now().UTC().Add(-20*time.Minute)).Scan(&busy); err != nil {
		return err
	}
	if busy > 0 {
		return fail(409, "INVALID_STATE", "a render is already in progress")
	}
	render := uuid.NewString()
	if _, err := tx.Exec(ctx, `INSERT INTO "Render" ("id", "campaignId", "storyboardId", "version", "spec")
		SELECT $1, $2::uuid, $3::uuid, COALESCE(MAX("version"), 0) + 1, json_build_object('scenes', $4::json) FROM "Render" WHERE "storyboardId" = $3::uuid`,
		render, id, board, string(spec)); err != nil {
		return err
	}
	if err := addOutbox(ctx, tx, "maintenance", "render", "render-"+render, map[string]string{"renderId": render}); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	writeJSON(w, 202, map[string]string{"operationId": render, "status": "QUEUED"})
	return nil
}

// decide records who approved or rejected exactly which file.
func (s *Server) decide(w http.ResponseWriter, r *http.Request, u User) error {
	id := r.PathValue("id")
	if _, err := uuid.Parse(id); err != nil {
		return notFound
	}
	var body struct {
		Decision       string `json:"decision"`
		Comment        string `json:"comment"`
		OverrideReason string `json:"overrideReason"`
	}
	if err := decode(w, r, &body); err != nil {
		return err
	}
	if (body.Decision != "APPROVED" && body.Decision != "REJECTED") || len(body.Comment) > 2000 || len(body.OverrideReason) > 2000 {
		return invalid("decision must be APPROVED or REJECTED")
	}
	ctx := r.Context()
	tx, err := s.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	var status, sum string
	var failed bool
	err = tx.QueryRow(ctx, `SELECT r."status"::text, a."sha256",
			EXISTS(SELECT 1 FROM "QaReport" q WHERE q."renderId" = r."id" AND q."verdict" = 'FAIL')
		FROM "Render" r JOIN "Asset" a ON a."id" = r."outputAssetId" WHERE r."id" = $1 FOR UPDATE OF r`, id).Scan(&status, &sum, &failed)
	if errors.Is(err, pgx.ErrNoRows) {
		return notFound
	}
	if err != nil {
		return err
	}
	if status != "AWAITING_APPROVAL" {
		return fail(409, "INVALID_STATE", "this render is not waiting for a decision")
	}
	if body.Decision == "APPROVED" && failed && !text(body.OverrideReason, 10, 2000) {
		return fail(409, "QA_FAILED", "the quality check failed: give a reason of at least 10 characters to approve anyway")
	}
	if _, err := tx.Exec(ctx, `INSERT INTO "Approval" ("id", "renderId", "userId", "decision", "renderSha256", "comment", "overrideReason")
		VALUES ($1, $2, $3, $4::text::"Decision", $5, $6, $7)`,
		uuid.NewString(), id, u.ID, body.Decision, sum, optional(body.Comment), optional(body.OverrideReason)); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE "Render" SET "status" = $2::text::"RenderStatus" WHERE "id" = $1`, id, body.Decision); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
