import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeConfig } from '../dist/packages/config/src/index.js';

test('ComfyUI LoRA strength limits are ordered and the default stays within them', () => {
  const config = normalizeConfig({
    llm: {
      apiKeys: [{
        name: 'ComfyUI',
        kind: 'comfyui',
        baseUrl: 'http://127.0.0.1:8188',
        comfyui: {
          profiles: [{
            id: 'custom-lora',
            name: 'Custom LoRA',
            workflow: { '1': { class_type: 'LoraLoader' } },
            lora: {
              nodeId: '1',
              catalog: [{ id: 'style', file: 'style.safetensors', minStrength: 1.5, maxStrength: 0.5, defaultStrength: 0.2 }],
            },
          }],
        },
      }],
    },
  });

  const item = config.llm.apiKeys[0].comfyui.profiles.find(profile => profile.id === 'custom-lora').lora.catalog[0];
  assert.equal(item.minStrength, 0.5);
  assert.equal(item.maxStrength, 1.5);
  assert.equal(item.defaultStrength, 0.5);
});
