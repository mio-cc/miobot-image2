/** Provider request protocols shared by the model layer and browser tooling. */
export type ProviderDialect =
  | 'openai'
  | 'responses'
  | 'anthropic'
  | 'gemini'
  | 'huggingface'
  | 'custom'
  | 'fal'
  | 'cloudbase';
