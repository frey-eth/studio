package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// The owner's ceiling. The API can lower the GPU limit but never raise it past this.
const budgetCeilingUSD = 50

type Config struct {
	DatabaseURL    string
	Listen         string
	StorageDir     string
	WorkflowsDir   string
	AllowedOrigins map[string]bool
	CookieSecure   bool
	GPULimitUSD    float64
	LedgerPrefix   string
	Checkpoint     string
	GPUTypes       []string
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func loadConfig() (Config, error) {
	c := Config{
		DatabaseURL:    os.Getenv("DATABASE_URL"),
		Listen:         env("API_LISTEN", "127.0.0.1:8080"),
		StorageDir:     env("STORAGE_LOCAL_DIR", ".data/storage"),
		WorkflowsDir:   env("WORKFLOWS_DIR", "packages/providers/workflows"),
		AllowedOrigins: map[string]bool{},
		CookieSecure:   env("COOKIE_SECURE", "false") == "true",
		Checkpoint:     env("KEYFRAME_CHECKPOINT", "flux1-schnell-fp8.safetensors"),
	}
	if c.DatabaseURL == "" {
		return c, fmt.Errorf("DATABASE_URL is required")
	}
	if env("STORAGE_DRIVER", "local") != "local" {
		return c, fmt.Errorf("the API supports STORAGE_DRIVER=local only for now")
	}
	for _, o := range strings.Split(env("WEB_ORIGIN", "http://localhost:3010"), ",") {
		c.AllowedOrigins[strings.TrimSpace(o)] = true
	}
	limit, err := strconv.ParseFloat(env("GPU_BUDGET_LIMIT_USD", "47"), 64)
	if err != nil || limit < 0 || limit > budgetCeilingUSD {
		return c, fmt.Errorf("GPU_BUDGET_LIMIT_USD must be between 0 and %d", budgetCeilingUSD)
	}
	c.GPULimitUSD = limit
	// Matches the worker: fake spend is booked under its own months.
	if env("GPU_BACKEND", "fake") == "fake" {
		c.LedgerPrefix = "fake:"
	}
	types := env("RUNPOD_GPU_TYPE", "")
	if env("GPU_BACKEND", "fake") == "fake" {
		types = "RTX 4090"
	}
	for _, t := range strings.Split(types, ",") {
		if t = strings.TrimSpace(t); t != "" {
			c.GPUTypes = append(c.GPUTypes, t)
		}
	}
	return c, nil
}
