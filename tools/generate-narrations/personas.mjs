/**
 * Genre personas + prompt template for OFFLINE narration generation.
 *
 * Single source of truth lives in js/narration-prompts.js (shared with the
 * on-device engine so offline packs and on-device generations can never
 * drift). This file only re-exports for the tool's historical import path.
 */
export {
  GENRE_PERSONAS,
  ANTI_HALLUCINATION_RULES,
  systemPromptFor,
  userPromptFor,
} from '../../js/narration-prompts.js';
