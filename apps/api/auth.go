package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"golang.org/x/crypto/bcrypt"
)

const (
	cookieName  = "yelio_session"
	sessionTTL  = 7 * 24 * time.Hour
	maxFailures = 5
	lockFor     = 15 * time.Minute
)

type User struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Role  string `json:"role"`
}

var unauthenticated = fail(401, "UNAUTHENTICATED", "sign in first")

// loginLimiter is per process: enough for a single API instance.
type loginLimiter struct {
	mu       sync.Mutex
	failures map[string][]time.Time
}

func newLimiter() *loginLimiter { return &loginLimiter{failures: map[string][]time.Time{}} }

func (l *loginLimiter) blocked(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	recent := l.failures[key][:0]
	for _, at := range l.failures[key] {
		if time.Since(at) < lockFor {
			recent = append(recent, at)
		}
	}
	l.failures[key] = recent
	return len(recent) >= maxFailures
}

func (l *loginLimiter) record(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// The API is reachable from the internet: made-up addresses must not grow this for ever.
	if len(l.failures) > 10_000 {
		l.failures = map[string][]time.Time{}
	}
	l.failures[key] = append(l.failures[key], time.Now())
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// A real hash compared when the user does not exist, so timing does not reveal which emails do.
var dummyHash, _ = bcrypt.GenerateFromPassword([]byte("not a password"), bcrypt.DefaultCost)

func (s *Server) login(w http.ResponseWriter, r *http.Request, _ User) error {
	var body struct{ Email, Password string }
	if err := decode(w, r, &body); err != nil {
		return err
	}
	email := strings.ToLower(strings.TrimSpace(body.Email))
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	key := host + "|" + email
	if s.limiter.blocked(key) {
		return fail(429, "RATE_LIMITED", "too many failed attempts; try again in 15 minutes")
	}
	var u User
	var hash string
	err := s.db.QueryRow(r.Context(),
		`SELECT "id", "email", "role"::text, "passwordHash" FROM "User" WHERE "email" = $1`, email).
		Scan(&u.ID, &u.Email, &u.Role, &hash)
	if errors.Is(err, pgx.ErrNoRows) {
		hash = string(dummyHash)
	} else if err != nil {
		return err
	}
	if bcrypt.CompareHashAndPassword([]byte(hash), []byte(body.Password)) != nil || u.ID == "" {
		s.limiter.record(key)
		return fail(401, "UNAUTHENTICATED", "wrong email or password")
	}
	token := randomHex(32)
	expires := time.Now().UTC().Add(sessionTTL)
	if _, err := s.db.Exec(r.Context(),
		`INSERT INTO "AuthSession" ("id", "tokenHash", "userId", "expiresAt") VALUES ($1, $2, $3, $4)`,
		uuid.NewString(), hashToken(token), u.ID, expires); err != nil {
		return err
	}
	http.SetCookie(w, s.cookie(token, int(sessionTTL.Seconds())))
	writeJSON(w, 200, u)
	return nil
}

func (s *Server) cookie(value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name: cookieName, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: s.cfg.CookieSecure, SameSite: http.SameSiteStrictMode,
	}
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request, _ User) error {
	if c, err := r.Cookie(cookieName); err == nil {
		if _, err := s.db.Exec(r.Context(),
			`DELETE FROM "AuthSession" WHERE "tokenHash" = $1`, hashToken(c.Value)); err != nil {
			return err
		}
	}
	http.SetCookie(w, s.cookie("", -1))
	w.WriteHeader(204)
	return nil
}

func (s *Server) authenticate(r *http.Request) (User, error) {
	var u User
	c, err := r.Cookie(cookieName)
	if err != nil {
		return u, unauthenticated
	}
	err = s.db.QueryRow(r.Context(),
		`SELECT u."id", u."email", u."role"::text FROM "AuthSession" a
		 JOIN "User" u ON u."id" = a."userId"
		 WHERE a."tokenHash" = $1 AND a."expiresAt" > $2`,
		hashToken(c.Value), time.Now().UTC()).Scan(&u.ID, &u.Email, &u.Role)
	if errors.Is(err, pgx.ErrNoRows) {
		return u, unauthenticated
	}
	return u, err
}

func createUser(ctx context.Context, s *Server, email, password, role string) error {
	if len(password) < 12 || len(password) > 72 {
		return errors.New("password must be 12 to 72 characters")
	}
	if role != "ADMIN" && role != "EDITOR" && role != "APPROVER" {
		return errors.New("role must be ADMIN, EDITOR or APPROVER")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(ctx,
		`INSERT INTO "User" ("id", "email", "passwordHash", "role") VALUES ($1, $2, $3, $4::text::"Role")
		 ON CONFLICT ("email") DO UPDATE SET "passwordHash" = $3, "role" = $4::text::"Role"`,
		uuid.NewString(), strings.ToLower(strings.TrimSpace(email)), string(hash), role)
	return err
}
