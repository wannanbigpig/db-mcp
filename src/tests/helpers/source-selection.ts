import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const sourceSelectionCapabilities = { elicitation: { form: {} } };

export function fixtureSourceSelection(client: Client): (sourceId: string) => void {
  let sourceId: string;
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    if (params.mode !== 'form') throw new Error('Expected a form');
    const choices = params.requestedSchema.properties.sourceId;
    assert.ok(choices && 'enum' in choices && choices.enum.includes(sourceId));
    return { action: 'accept', content: { sourceId } };
  });
  return id => { sourceId = id; };
}
