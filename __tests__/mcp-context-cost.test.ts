/**
 * What the MCP server costs an agent before it answers anything: the
 * instructions and the always-loaded tool definitions go out with every
 * request, so their size is a budget, not a style preference.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { SERVER_INSTRUCTIONS } from '../src/mcp/server-instructions';
import { getStaticTools } from '../src/mcp/tools';

// The suite runs explore in source mode (vitest.config.mts); this is the shipped default.
vi.stubEnv('CODEGRAPH_EXPLORE_MODE', 'map');
afterAll(() => vi.unstubAllEnvs());

const tools = getStaticTools();
const alwaysLoaded = tools.filter((t) => t._meta?.['anthropic/alwaysLoad']);

describe('MCP context cost', () => {
  it('keeps the instructions and always-loaded tools within 2,800 characters', () => {
    expect(alwaysLoaded.map((t) => t.name).sort()).toEqual(['codegraph_explore', 'codegraph_node']);
    const chars = SERVER_INSTRUCTIONS.length + JSON.stringify(alwaysLoaded).length;
    expect(chars).toBeLessThanOrEqual(2_800);
  });

  it('does not advertise the source mode, which agents pick over the map when told about it', () => {
    expect(SERVER_INSTRUCTIONS).not.toMatch(/mode: *"source"/);
    const explore = tools.find((t) => t.name === 'codegraph_explore')!;
    expect(explore.inputSchema.properties).not.toHaveProperty('mode');
    expect(JSON.stringify(explore)).not.toMatch(/\bsource\b/);
  });
});
