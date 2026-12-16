package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5/pgxpool"
)

type Server struct {
	cfg     Config
	db      *pgxpool.Pool
	log     *slog.Logger
	limiter *loginLimiter
}

type apiError struct {
	status  int
	code    string
	message string
}

func (e apiError) Error() string { return e.message }

func fail(status int, code, message string) error { return apiError{status, code, message} }

func invalid(message string) error { return fail(400, "VALIDATION_FAILED", message) }

var notFound = fail(404, "NOT_FOUND", "not found")

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

type handler func(w http.ResponseWriter, r *http.Request, u User) error

// handle adds origin checking, authentication, role checking and the error envelope.
// roles == nil means any signed-in user; public handlers use s.public.
func (s *Server) handle(roles []string, h handler) http.HandlerFunc {
	return s.public(func(w http.ResponseWriter, r *http.Request, _ User) error {
		u, err := s.authenticate(r)
		if err != nil {
			return err
		}
		if roles != nil && u.Role != "ADMIN" {
			allowed := false
			for _, role := range roles {
				allowed = allowed || role == u.Role
			}
			if !allowed {
				return fail(403, "FORBIDDEN", "your role cannot do this")
			}
		}
		return h(w, r, u)
	})
}

func (s *Server) public(h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		trace := randomHex(8)
		var err error
		// Cookies are SameSite=Strict; refusing foreign origins is a second CSRF barrier.
		origin := r.Header.Get("Origin")
		if r.Method != http.MethodGet && origin != "" && !s.cfg.AllowedOrigins[origin] {
			err = fail(403, "FORBIDDEN", "origin not allowed")
		} else {
			err = h(w, r, User{})
		}
		if err == nil {
			return
		}
		var known apiError
		var tooLarge *http.MaxBytesError
		switch {
		case errors.As(err, &known):
		case errors.As(err, &tooLarge):
			known = apiError{413, "VALIDATION_FAILED", "request body too large"}
		default:
			s.log.Error("request failed", "traceId", trace, "path", r.URL.Path, "error", err)
			known = apiError{500, "INTERNAL", "internal error"}
		}
		writeJSON(w, known.status, map[string]any{"error": map[string]string{
			"code": known.code, "message": known.message, "traceId": trace,
		}})
	}
}

func decode(w http.ResponseWriter, r *http.Request, into any) error {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if err := json.NewDecoder(r.Body).Decode(into); err != nil {
		return invalid("body must be valid JSON")
	}
	return nil
}

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()
	editor, admin := []string{"EDITOR"}, []string{"ADMIN"}

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := s.db.Ping(r.Context()); err != nil {
			writeJSON(w, 503, map[string]bool{"ok": false})
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /api/v1/auth/login", s.public(s.login))
	mux.HandleFunc("POST /api/v1/auth/logout", s.handle(nil, s.logout))
	mux.HandleFunc("GET /api/v1/auth/me", s.handle(nil, func(w http.ResponseWriter, _ *http.Request, u User) error {
		writeJSON(w, 200, u)
		return nil
	}))

	mux.HandleFunc("POST /api/v1/assets/uploads", s.handle(editor, s.upload))
	mux.HandleFunc("GET /api/v1/assets/{id}/content", s.handle(nil, s.assetContent))

	mux.HandleFunc("POST /api/v1/jobs", s.handle(editor, s.createJob))
	mux.HandleFunc("GET /api/v1/jobs", s.handle(nil, s.listJobs))
	mux.HandleFunc("GET /api/v1/jobs/{id}", s.handle(nil, s.getJob))
	mux.HandleFunc("POST /api/v1/jobs/{id}/cancel", s.handle(editor, s.cancelJob))
	mux.HandleFunc("POST /api/v1/jobs/{id}/retry", s.handle(editor, s.retryJob))

	mux.HandleFunc("GET /api/v1/brand-kits", s.handle(nil, s.listBrandKits))
	mux.HandleFunc("POST /api/v1/brand-kits", s.handle(admin, s.createBrandKit))
	mux.HandleFunc("GET /api/v1/campaigns", s.handle(nil, s.listCampaigns))
	mux.HandleFunc("POST /api/v1/campaigns", s.handle(editor, s.createCampaign))
	mux.HandleFunc("GET /api/v1/campaigns/{id}", s.handle(nil, s.getCampaign))
	mux.HandleFunc("POST /api/v1/campaigns/{id}/concepts:generate", s.handle(editor, s.generateConcepts))
	mux.HandleFunc("POST /api/v1/concepts/{id}/select", s.handle(editor, s.selectConcept))
	mux.HandleFunc("POST /api/v1/concepts/{id}/storyboard:generate", s.handle(editor, s.generateStoryboard))
	mux.HandleFunc("GET /api/v1/gpu/types", s.handle(nil, s.listGPUTypes))
	mux.HandleFunc("POST /api/v1/campaigns/{id}/storyboard", s.handle(editor, s.createStoryboard))
	mux.HandleFunc("POST /api/v1/campaigns/{id}/renders", s.handle(editor, s.createRender))
	mux.HandleFunc("POST /api/v1/renders/{id}/decision", s.handle([]string{"APPROVER"}, s.decide))
	mux.HandleFunc("POST /api/v1/scenes/{id}/image", s.handle(editor, s.sceneImage))
	mux.HandleFunc("PUT /api/v1/scenes/{id}/image", s.handle(editor, s.useUpload))
	mux.HandleFunc("POST /api/v1/scenes/{id}/video", s.handle(editor, s.sceneVideo))
	mux.HandleFunc("PATCH /api/v1/scenes/{id}", s.handle(editor, s.updateScene))
	mux.HandleFunc("GET /api/v1/budget", s.handle(nil, s.getBudget))
	mux.HandleFunc("PUT /api/v1/budget/GPU", s.handle(admin, s.putBudget))
	mux.HandleFunc("GET /api/v1/gpu/sessions", s.handle(nil, s.listSessions))
	mux.HandleFunc("POST /api/v1/gpu/sessions/{id}/stop", s.handle(admin, s.stopSession))
	mux.HandleFunc("GET /api/v1/events", s.handle(nil, s.events))
	return mux
}
