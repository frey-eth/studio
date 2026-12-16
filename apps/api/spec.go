package main

import (
	"encoding/json"
	"fmt"
	"regexp"
)

// GenerationParams mirrors the Zod schemas in packages/contracts. Both sides are tested
// against packages/contracts/fixtures/generation-specs.json so they cannot drift silently.
type GenerationParams struct {
	Prompt         string `json:"prompt"`
	NegativePrompt string `json:"negativePrompt"`
	Seed           int64  `json:"seed"`
	Width          int    `json:"width"`
	Height         int    `json:"height"`
	Checkpoint     string `json:"checkpoint,omitempty"`
	InputImageKey  string `json:"inputImageKey,omitempty"`
	LengthFrames   int    `json:"lengthFrames,omitempty"`
	FPS            int    `json:"fps,omitempty"`
}

type rawParams struct {
	Prompt         *string `json:"prompt"`
	NegativePrompt *string `json:"negativePrompt"`
	Seed           *int64  `json:"seed"`
	Width          *int    `json:"width"`
	Height         *int    `json:"height"`
	Checkpoint     *string `json:"checkpoint"`
	InputImageKey  *string `json:"inputImageKey"`
	LengthFrames   *int    `json:"lengthFrames"`
	FPS            *int    `json:"fps"`
}

const maxSafeInteger = 1<<53 - 1

var inputKey = regexp.MustCompile(`^(inputs|takes)/[A-Za-z0-9._/-]+$`)

func parseSpec(kind string, body json.RawMessage) (GenerationParams, error) {
	var r rawParams
	var p GenerationParams
	if err := json.Unmarshal(body, &r); err != nil {
		return p, fmt.Errorf("params: %w", err)
	}
	if r.Prompt == nil || len(*r.Prompt) < 1 || len([]rune(*r.Prompt)) > 4000 {
		return p, fmt.Errorf("prompt must be 1 to 4000 characters")
	}
	p.Prompt = *r.Prompt
	if r.NegativePrompt != nil {
		if len([]rune(*r.NegativePrompt)) > 4000 {
			return p, fmt.Errorf("negativePrompt is too long")
		}
		p.NegativePrompt = *r.NegativePrompt
	}
	if r.Seed == nil || *r.Seed < 0 || *r.Seed > maxSafeInteger {
		return p, fmt.Errorf("seed must be a non-negative integer")
	}
	p.Seed = *r.Seed
	p.Width, p.Height = 704, 1280
	if r.Width != nil {
		p.Width = *r.Width
	}
	if r.Height != nil {
		p.Height = *r.Height
	}
	for _, d := range []int{p.Width, p.Height} {
		if d < 256 || d > 1280 || d%16 != 0 {
			return p, fmt.Errorf("width and height must be 256 to 1280 in steps of 16")
		}
	}
	switch kind {
	case "TEXT_TO_IMAGE":
		if r.Checkpoint == nil || *r.Checkpoint == "" {
			return p, fmt.Errorf("checkpoint is required")
		}
		p.Checkpoint = *r.Checkpoint
	case "IMAGE_TO_VIDEO":
		if r.InputImageKey == nil || !inputKey.MatchString(*r.InputImageKey) {
			return p, fmt.Errorf("inputImageKey must name an uploaded image")
		}
		p.InputImageKey = *r.InputImageKey
		p.LengthFrames, p.FPS = 121, 24
		if r.LengthFrames != nil {
			p.LengthFrames = *r.LengthFrames
		}
		if p.LengthFrames < 5 || p.LengthFrames > 121 || p.LengthFrames%4 != 1 {
			return p, fmt.Errorf("lengthFrames must be 4n+1 between 5 and 121")
		}
		if r.FPS != nil && *r.FPS != 24 {
			return p, fmt.Errorf("fps must be 24")
		}
	default:
		return p, fmt.Errorf("unknown kind")
	}
	return p, nil
}
