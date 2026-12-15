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
