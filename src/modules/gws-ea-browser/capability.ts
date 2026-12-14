import { registerCapability } from '../../capabilities.js';

registerCapability('browser', {
  description: 'Host browser actions, sign-in, payments, principal decisions, and watches for sealed browser errands',
  default: 'off',
  instructions: ['gws-ea-browser'],
});

registerCapability('browser-judge', {
  description: 'Sealed multimodal alignment verifier for gated browser actions',
  default: 'off',
});
