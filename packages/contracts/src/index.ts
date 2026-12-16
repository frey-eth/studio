import { z } from 'zod';

export const GenerationKind = z.enum(['TEXT_TO_IMAGE', 'IMAGE_TO_VIDEO']);
export type GenerationKind = z.infer<typeof GenerationKind>;

/** Wan latent sizes must be multiples of 16. */
const dimension = z.number().int().min(256).max(1280).multipleOf(16);

export const GenerationParams = z.object({
  prompt: z.string().min(1).max(4000),
  negativePrompt: z.string().max(4000).default(''),
  seed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  width: dimension.default(704),
  height: dimension.default(1280),
});

export const ImageParams = GenerationParams.extend({
  checkpoint: z.string().min(1),
});

export const VideoParams = GenerationParams.extend({
  /** Storage key of the approved keyframe. */
  inputImageKey: z.string().min(1),
  /** Wan frame counts are 4n + 1; 121 frames is 5 s at 24 fps. */
  lengthFrames: z
    .number()
    .int()
    .min(5)
    .max(121)
    .refine((n) => n % 4 === 1, 'must be 4n + 1')
    .default(121),
  fps: z.literal(24).default(24),
});

export const GenerationSpec = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('TEXT_TO_IMAGE'), params: ImageParams }),
  z.object({ kind: z.literal('IMAGE_TO_VIDEO'), params: VideoParams }),
]);
export type GenerationSpec = z.infer<typeof GenerationSpec>;
export type GenerationSpecInput = z.input<typeof GenerationSpec>;

export const Objective = z.enum(['BRAND_AWARENESS', 'USER_ACQUISITION', 'EXPERT_ACQUISITION']);

export const CampaignBrief = z.object({
  goal: z.string().min(10).max(1000),
  audience: z.string().min(5).max(1000),
  keyMessage: z.string().max(500),
  callToAction: z.string().max(120),
  durationSec: z.number().int().min(10).max(40),
  constraints: z.array(z.string().max(200)).max(20).default([]),
});
export type CampaignBrief = z.infer<typeof CampaignBrief>;

export const Concept = z.object({
  title: z.string(),
  hook: z.string(),
  narrative: z.string(),
  visualStyle: z.string(),
  targetEmotion: z.string(),
  rationale: z.string(),
});
export type Concept = z.infer<typeof Concept>;
/** The model is asked for this shape; the count of five is checked after it replies. */
export const ConceptSet = z.object({ concepts: z.array(Concept) });

export const ResearchInsights = z.object({
  insights: z.array(z.object({ finding: z.string(), sourceUrl: z.string() })),
});
export type ResearchInsights = z.infer<typeof ResearchInsights>;

export const Script = z.object({ title: z.string(), lines: z.array(z.string()) });

export const StoryboardScene = z.object({
  keyframePrompt: z.string(),
  motionPrompt: z.string(),
  voiceLine: z.string().nullable(),
  durationMs: z.number().int(),
});
/** Scene count and durations are checked after the model replies. */
export const Storyboard = z.object({ scenes: z.array(StoryboardScene) });
