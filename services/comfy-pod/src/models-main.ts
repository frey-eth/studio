import { readFile } from 'node:fs/promises';
import { ensureModels, parseManifest } from './models.js';

const manifestPath = process.env.MODEL_MANIFEST ?? '/opt/yelio/models.manifest.json';
const modelsRoot = process.env.COMFY_MODELS_DIR ?? '/workspace/models';

const log = (message: string, fields?: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ level: 'info', msg: message, ...fields })}\n`);
};

try {
  const manifest = parseManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
  const outcomes = await ensureModels(manifest, { modelsRoot, log });
  log('models ready', { outcomes });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
