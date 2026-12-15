import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { GenerationKind } from '@yelio/contracts';
import { z } from 'zod';

const Template = z.object({
  name: z.string(),
  version: z.number().int(),
  params: z.record(z.string(), z.tuple([z.string(), z.string()])),
  graph: z.record(
    z.string(),
    z.object({ class_type: z.string(), inputs: z.record(z.string(), z.unknown()) }),
  ),
});
export type WorkflowTemplate = z.infer<typeof Template> & { hash: string };
export type WorkflowGraph = WorkflowTemplate['graph'];

const FILES: Record<GenerationKind, string> = {
  TEXT_TO_IMAGE: 'keyframe-checkpoint-t2i',
  IMAGE_TO_VIDEO: 'wan22-ti2v-5b-i2v',
};

export function loadWorkflow(kind: GenerationKind): WorkflowTemplate {
  const text = readFileSync(new URL(`../workflows/${FILES[kind]}.json`, import.meta.url), 'utf8');
  const hash = createHash('sha256').update(text).digest('hex');
  return { ...Template.parse(JSON.parse(text)), hash };
}

/** Returns a copy of the graph with values placed on the inputs named by the parameter map. */
export function bindWorkflow(
  template: WorkflowTemplate,
  values: Record<string, unknown>,
): WorkflowGraph {
  const graph = structuredClone(template.graph);
  for (const [name, [nodeId, input]] of Object.entries(template.params)) {
    const value = values[name];
    if (value === undefined) throw new Error(`${template.name}: missing parameter "${name}"`);
    const node = graph[nodeId];
    if (!node || !(input in node.inputs)) {
      throw new Error(`${template.name}: "${name}" points at missing ${nodeId}.${input}`);
    }
    node.inputs[input] = value;
  }
  return graph;
}
