import type { ToolSpec } from 'cortico/core/types.ts';

export const FISH_VOICE_TOOL_DECLS: readonly ToolSpec[] = [
  {
    name: 'fish_voice_switch',
    description:
      'Switch the active Fish Audio voice preset, temporarily adjust speaking speed, list available presets, or silence ongoing speech.',
    tags: ['speak'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'select', 'hush'],
          description:
            'Action to perform: list presets, select a preset (and optionally set speed), or hush/silence playback immediately.',
        },
        presetId: {
          type: 'string',
          description: 'Target preset id when action is select.',
        },
        speed: {
          type: 'number',
          minimum: 0.5,
          maximum: 2.0,
          description: 'Optional speaking speed multiplier between 0.5 and 2.0.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'fish_speak',
    description:
      'Speak a line aloud via Fish Audio streaming TTS and return right as the first audio frame begins playing. Call immediately before pet_say ONLY when Audio-Bubble Sync Mode is enabled. CRITICAL: text MUST be an exact verbatim copy of the immediately following pet_say script (you may copy 【mood】/<action> tags verbatim; they are stripped automatically). Never summarize, paraphrase, or add extra sentences in pet_say, and never call fish_speak without a paired pet_say.',
    tags: ['speak'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: {
          type: 'string',
          description:
            'Exact verbatim copy of the following pet_say script (may include 【mood】/<action> tags). Do not shorten, rewrite, or omit tail sentences.',
        },
      },
      required: ['text'],
    },
  },
];
