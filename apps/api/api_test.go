package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

var testURL = func() string {
	base := os.Getenv("TEST_DATABASE_URL")
	if base == "" {
		base = "postgresql://yelio:yelio_local_only@localhost:55432"
	}
	return base + "/yelio_test_api"
}()

func TestMain(m *testing.M) {
	// Apply the real Prisma migrations: the API must work against the same schema as the worker.
	cmd := exec.Command("node", "node_modules/prisma/build/index.js", "migrate", "deploy")
	cmd.Dir = "../../packages/db"
	cmd.Env = append(os.Environ(), "DATABASE_URL="+testURL)
	if out, err := cmd.CombinedOutput(); err != nil {
		os.Stderr.Write(out)
		os.Exit(1)
	}
	os.Exit(m.Run())
}

type client struct {
	t    *testing.T
	http *http.Client
	base string
}

func setup(t *testing.T) (*Server, func(role string) *client, string) {
	t.Helper()
	cfg := Config{
		DatabaseURL: testURL, StorageDir: t.TempDir(), WorkflowsDir: "../../packages/providers/workflows",
		AllowedOrigins: map[string]bool{"http://web": true}, GPULimitUSD: 47, LedgerPrefix: "fake:", Checkpoint: "c.safetensors",
		GPUTypes: []string{"RTX 4090", "L40"},
	}
	s, err := newServer(context.Background(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.db.Close)
	_, err = s.db.Exec(context.Background(),
		`TRUNCATE "User","AuthSession","IdempotencyRecord","GenerationJob","OutboxEvent","EventLog","GpuSession","BudgetPeriod","Asset","BrandKit","Campaign" CASCADE`)
	if err != nil {
		t.Fatal(err)
	}
	web := httptest.NewServer(s.routes())
	t.Cleanup(web.Close)
	login := func(role string) *client {
		email := strings.ToLower(role) + "@test.local"
		if err := createUser(context.Background(), s, email, "correct horse battery", role); err != nil {
			t.Fatal(err)
		}
		jar, _ := cookiejar.New(nil)
		c := &client{t, &http.Client{Jar: jar}, web.URL}
		c.json("POST", "/api/v1/auth/login", map[string]string{"email": email, "password": "correct horse battery"}, nil, 200)
		return c
	}
	return s, login, web.URL
}

func (c *client) do(method, path string, body []byte, headers map[string]string) (int, []byte, http.Header) {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	return res.StatusCode, data, res.Header
}

func (c *client) json(method, path string, body any, headers map[string]string, want int) map[string]any {
	c.t.Helper()
	var raw []byte
	if body != nil {
		raw, _ = json.Marshal(body)
	}
	status, data, _ := c.do(method, path, raw, headers)
	if status != want {
		c.t.Fatalf("%s %s: got %d want %d: %s", method, path, status, want, data)
	}
	var out map[string]any
	_ = json.Unmarshal(data, &out)
	return out
}

var png = append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, 64)...)

func video(key string, seed int) map[string]any {
	return map[string]any{"kind": "IMAGE_TO_VIDEO", "params": map[string]any{"prompt": "push in", "seed": seed, "inputImageKey": key, "lengthFrames": 25}}
}

func upload(c *client) string {
	status, data, _ := c.do("POST", "/api/v1/assets/uploads", png, nil)
	if status != 201 {
		c.t.Fatalf("upload: %d %s", status, data)
	}
	var out struct{ Key string }
	_ = json.Unmarshal(data, &out)
	return out.Key
}

func idem(k string) map[string]string { return map[string]string{"Idempotency-Key": k} }

func TestSharedSpecFixtures(t *testing.T) {
	data, err := os.ReadFile("../../packages/contracts/fixtures/generation-specs.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Kind string
		Valid      bool
		Params     json.RawMessage
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		if _, err := parseSpec(c.Kind, c.Params); (err == nil) != c.Valid {
			t.Errorf("%s: valid=%v, error=%v", c.Name, c.Valid, err)
		}
	}
}

func TestAuthAndRoles(t *testing.T) {
	_, login, base := setup(t)
	anon := &client{t, &http.Client{}, base}
	anon.json("GET", "/api/v1/jobs", nil, nil, 401)
	approver := login("APPROVER")
	approver.json("GET", "/api/v1/jobs", nil, nil, 200)
	approver.json("POST", "/api/v1/jobs", video("inputs/x.png", 1), idem("key-00001"), 403)
	editor := login("EDITOR")
	editor.json("POST", "/api/v1/gpu/sessions/00000000-0000-0000-0000-000000000000/stop", nil, nil, 403)
	// A foreign origin cannot make a signed-in browser change anything.
	editor.json("POST", "/api/v1/auth/logout", nil, map[string]string{"Origin": "http://evil"}, 403)
	editor.json("POST", "/api/v1/auth/logout", nil, map[string]string{"Origin": "http://web"}, 204)
	editor.json("GET", "/api/v1/auth/me", nil, nil, 401)
	for i := 0; i < maxFailures; i++ {
		anon.json("POST", "/api/v1/auth/login", map[string]string{"email": "nobody@test.local", "password": "x"}, nil, 401)
	}
	anon.json("POST", "/api/v1/auth/login", map[string]string{"email": "nobody@test.local", "password": "x"}, nil, 429)
}

func TestJobLifecycle(t *testing.T) {
	s, login, _ := setup(t)
	c := login("EDITOR")
	key := upload(c)
	c.json("POST", "/api/v1/jobs", video(key, 1), nil, 400)
	c.json("POST", "/api/v1/jobs", video("inputs/missing.png", 1), idem("key-00001"), 400)
	c.json("POST", "/api/v1/jobs", video("inputs/../../etc/passwd", 1), idem("key-00001"), 400)

	first := c.json("POST", "/api/v1/jobs", video(key, 1), idem("key-00001"), 202)
	again := c.json("POST", "/api/v1/jobs", video(key, 1), idem("key-00001"), 202)
	if first["operationId"] != again["operationId"] {
		t.Fatal("same key made two jobs")
	}
	c.json("POST", "/api/v1/jobs", video(key, 2), idem("key-00001"), 409)
	var rows int
	_ = s.db.QueryRow(context.Background(), `SELECT count(*) FROM "OutboxEvent" WHERE "queue" = 'gpu'`).Scan(&rows)
	if rows != 1 {
		t.Fatalf("outbox rows: %d", rows)
	}

	id := first["operationId"].(string)
	c.json("POST", "/api/v1/jobs/"+id+"/retry", nil, nil, 409)
	if got := c.json("POST", "/api/v1/jobs/"+id+"/cancel", nil, nil, 200); got["status"] != "CANCELLED" {
		t.Fatal(got)
	}
	c.json("POST", "/api/v1/jobs/"+id+"/cancel", nil, nil, 409)
	if got := c.json("POST", "/api/v1/jobs/"+id+"/retry", nil, nil, 200); got["status"] != "QUEUED" {
		t.Fatal(got)
	}
	list := c.json("GET", "/api/v1/jobs?limit=1", nil, nil, 200)
	if len(list["items"].([]any)) != 1 {
		t.Fatal(list)
	}
	c.json("GET", "/api/v1/jobs/not-a-uuid", nil, nil, 404)
}

func TestAssetsBudgetSessionsEvents(t *testing.T) {
	s, login, _ := setup(t)
	c := login("ADMIN")
	ctx := context.Background()
	key := upload(c)
	if status, _, _ := c.do("POST", "/api/v1/assets/uploads", []byte("not a png"), nil); status != 400 {
		t.Fatal("accepted a non-PNG", status)
	}
	const asset = "11111111-1111-1111-1111-111111111111"
	if _, err := s.db.Exec(ctx, `INSERT INTO "Asset" ("id","kind","r2Key","sha256","mimeType","sizeBytes") VALUES ($1,'KEYFRAME',$2,'x','image/png',72)`, asset, key); err != nil {
		t.Fatal(err)
	}
	status, data, _ := c.do("GET", "/api/v1/assets/"+asset+"/content", nil, map[string]string{"Range": "bytes=0-3"})
	if status != 206 || string(data) != "\x89PNG" {
		t.Fatalf("range: %d %q", status, data)
	}

	budget := c.json("GET", "/api/v1/budget", nil, nil, 200)
	if budget["limitMicros"] != "47000000" || budget["simulated"] != true {
		t.Fatal(budget)
	}
	c.json("PUT", "/api/v1/budget/GPU", map[string]string{}, nil, 409)

	const session = "22222222-2222-2222-2222-222222222222"
	if _, err := s.db.Exec(ctx, `INSERT INTO "GpuSession" ("id","activeSlot","status","gpuType","hourlyRateMicros","maxCostMicros","stopAt") VALUES ($1,1,'RUNNING','g',1,1,$2)`, session, time.Now().UTC().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got := c.json("GET", "/api/v1/gpu/sessions", nil, nil, 200); len(got["items"].([]any)) != 1 {
		t.Fatal(got)
	}
	c.json("POST", "/api/v1/gpu/sessions/"+session+"/stop", nil, nil, 202)

	req, _ := http.NewRequest("GET", c.base+"/api/v1/events", nil)
	streamCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	res, err := c.http.Do(req.WithContext(streamCtx))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	lines := bufio.NewScanner(res.Body)
	lines.Scan() // ": connected"
	if _, err := s.db.Exec(ctx, `INSERT INTO "EventLog" ("type","payload") VALUES ('job.updated','{"jobId":"a"}')`); err != nil {
		t.Fatal(err)
	}
	for lines.Scan() {
		if lines.Text() == "event: job.updated" {
			return
		}
	}
	t.Fatal("event not delivered")
}

func TestCampaignFlow(t *testing.T) {
	s, login, _ := setup(t)
	admin, editor := login("ADMIN"), login("EDITOR")
	kit := map[string]any{"name": "Yelio", "language": "vi", "voiceGuide": "Warm and calm.", "bannedPhrases": []string{" x ", ""}}
	editor.json("POST", "/api/v1/brand-kits", kit, nil, 403)
	admin.json("POST", "/api/v1/brand-kits", kit, nil, 201)
	second := admin.json("POST", "/api/v1/brand-kits", kit, nil, 201)
	items := editor.json("GET", "/api/v1/brand-kits", nil, nil, 200)["items"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["version"] != float64(2) {
		t.Fatal(items)
	}
	campaign := map[string]any{"name": "c", "brandKitId": second["id"], "objective": "BRAND_AWARENESS",
		"brief": map[string]any{"goal": "introduce the product", "audience": "workers", "durationSec": 20}}
	bad := map[string]any{"name": "c", "brandKitId": second["id"], "objective": "NOPE", "brief": campaign["brief"]}
	editor.json("POST", "/api/v1/campaigns", bad, nil, 400)
	id := editor.json("POST", "/api/v1/campaigns", campaign, nil, 201)["id"].(string)

	editor.json("POST", "/api/v1/campaigns/"+id+"/concepts:generate", nil, nil, 202)
	editor.json("POST", "/api/v1/campaigns/"+id+"/concepts:generate", nil, nil, 409)
	var queued int
	_ = s.db.QueryRow(context.Background(), `SELECT count(*) FROM "OutboxEvent" WHERE "queue" = 'llm'`).Scan(&queued)
	if queued != 1 {
		t.Fatal("outbox rows", queued)
	}
	const concept = "33333333-3333-3333-3333-333333333333"
	if _, err := s.db.Exec(context.Background(), `INSERT INTO "Concept" ("id","campaignId","batch","position","content") VALUES ($1,$2,1,1,'{"title":"t"}')`, concept, id); err != nil {
		t.Fatal(err)
	}
	editor.json("POST", "/api/v1/concepts/"+concept+"/storyboard:generate", nil, nil, 409)
	editor.json("POST", "/api/v1/concepts/"+concept+"/select", nil, nil, 204)
	got := editor.json("GET", "/api/v1/campaigns/"+id, nil, nil, 200)
	if got["status"] != "CONCEPT_SELECTED" || got["concepts"].([]any)[0].(map[string]any)["status"] != "SELECTED" {
		t.Fatal(got)
	}

	ctx := context.Background()
	if _, err := s.db.Exec(ctx, `UPDATE "AgentRun" SET "status" = 'SUCCEEDED'`); err != nil {
		t.Fatal(err)
	}
	editor.json("POST", "/api/v1/concepts/"+concept+"/storyboard:generate", nil, nil, 202)
	const scene = "66666666-6666-6666-6666-666666666666"
	for _, sql := range []string{
		`INSERT INTO "Script" ("id","conceptId","version","content") VALUES ('44444444-4444-4444-4444-444444444444','` + concept + `',1,'{}')`,
		`INSERT INTO "Storyboard" ("id","scriptId","version") VALUES ('55555555-5555-5555-5555-555555555555','44444444-4444-4444-4444-444444444444',1)`,
		`INSERT INTO "Scene" ("id","storyboardId","position","keyframePrompt","motionPrompt","durationMs") VALUES ('` + scene + `','55555555-5555-5555-5555-555555555555',1,'a','b',2000)`,
	} {
		if _, err := s.db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	edit := map[string]any{"keyframePrompt": "new", "motionPrompt": "pan", "voiceLine": "Hẹn hò nhé", "durationMs": 3000}
	editor.json("PATCH", "/api/v1/scenes/"+scene, edit, nil, 422)
	edit["voiceLine"] = "Chào buổi sáng"
	editor.json("PATCH", "/api/v1/scenes/"+scene, edit, nil, 204)
	scenes := editor.json("GET", "/api/v1/campaigns/"+id, nil, nil, 200)["scenes"].([]any)
	if scenes[0].(map[string]any)["keyframePrompt"] != "new" {
		t.Fatal(scenes)
	}
}

func TestProductionLine(t *testing.T) {
	s, login, _ := setup(t)
	c := login("EDITOR")
	ctx := context.Background()
	kit, campaign := "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
	if _, err := s.db.Exec(ctx, `INSERT INTO "BrandKit" ("id","name","version","language","voiceGuide","bannedPhrases","palette")
		VALUES ($1,'Yelio',1,'vi','x','{}','{}')`, kit); err != nil {
		t.Fatal(err)
	}
	if _, err := s.db.Exec(ctx, `INSERT INTO "Campaign" ("id","brandKitId","name","objective","brief","updatedAt")
		VALUES ($1,$2,'Dinner','BRAND_AWARENESS','{}',now())`, campaign, kit); err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/campaigns/" + campaign
	scene := map[string]any{"keyframePrompt": "friends at dinner", "motionPrompt": "push in", "voiceLine": "Cùng ăn tối", "durationMs": 2000}
	c.json("POST", base+"/storyboard", map[string]any{"scenes": []any{map[string]any{"keyframePrompt": "a dating night", "motionPrompt": "x", "durationMs": 2000}}}, nil, 422)
	c.json("POST", base+"/storyboard", map[string]any{"scenes": []any{scene}}, nil, 201)
	first := func() map[string]any {
		return c.json("GET", base, nil, nil, 200)["scenes"].([]any)[0].(map[string]any)
	}
	path := "/api/v1/scenes/" + first()["id"].(string)
	c.json("POST", path+"/video", map[string]any{}, nil, 409)
	c.json("POST", path+"/image", map[string]any{"gpuType": "nope"}, nil, 400)
	c.json("POST", path+"/image", map[string]any{"gpuType": "L40"}, nil, 202)
	c.json("POST", path+"/image", map[string]any{}, nil, 409)
	c.json("PUT", path+"/image", map[string]any{"key": upload(c)}, nil, 204)
	c.json("POST", path+"/video", map[string]any{}, nil, 202)
	c.json("POST", base+"/renders", nil, nil, 409)
	if _, err := s.db.Exec(ctx, `UPDATE "Scene" SET "selectedAssetId" = "keyframeAssetId"`); err != nil {
		t.Fatal(err)
	}
	render := c.json("POST", base+"/renders", nil, nil, 202)["operationId"].(string)
	c.json("POST", base+"/renders", nil, nil, 409)
	decision := "/api/v1/renders/" + render + "/decision"
	c.json("POST", decision, map[string]any{"decision": "APPROVED"}, nil, 403)
	approver := login("APPROVER")
	approver.json("POST", decision, map[string]any{"decision": "APPROVED"}, nil, 404)
	for _, sql := range []string{
		`UPDATE "Render" SET "status" = 'AWAITING_APPROVAL', "outputAssetId" = (SELECT "id" FROM "Asset" LIMIT 1)`,
		`INSERT INTO "QaReport" ("id","renderId","verdict","checks") SELECT gen_random_uuid(), "id", 'FAIL', '[]' FROM "Render"`,
	} {
		if _, err := s.db.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	approver.json("POST", decision, map[string]any{"decision": "APPROVED"}, nil, 409)
	approver.json("POST", decision, map[string]any{"decision": "APPROVED", "overrideReason": "checked it by eye"}, nil, 204)
	approver.json("POST", decision, map[string]any{"decision": "REJECTED"}, nil, 409)
}

func TestFrames(t *testing.T) {
	for ms, want := range map[int]int{1000: 25, 2000: 49, 3000: 73, 5000: 121} {
		if got := frames(ms); got != want {
			t.Errorf("frames(%d) = %d, want %d", ms, got, want)
		}
	}
}
