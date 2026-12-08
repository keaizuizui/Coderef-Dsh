/**
 * Skill orchestration: the layer that turns 5.x skill discipline into mechanism.
 *
 * Three pieces, each owning one thing 5.x could only ask for in prose:
 *   - the confirmation gate (软确认门): a question the user actually answers,
 *     and a judgement a guard can refuse on;
 *   - the stage machine (阶段状态机): the governance chain as ordered state,
 *     so "不可跳级" and "未确认不得进下一阶段" are properties, not requests;
 *   - the dream protocol (梦协议): look at the dream before starting, and seed
 *     a note at the four moments 5.x names.
 *
 * What this layer deliberately does NOT do: put the 5.x SKILL.md text into a
 * system prompt. dsh resolves a skill on demand and exposes it on demand, so
 * the skill's prose is already available when it is needed; what was missing is
 * the part prose cannot do — refuse a call, and remember that the user said no.
 */
export { createConfirmationGate, CANONICAL_OPTIONS, CONFIRMATION_STATES } from './confirmation.js'
export { createStageMachine } from './stages.js'
export { createDreamProtocol, SEED_TRIGGERS, MAX_SEEDS_PER_TURN, MAX_SEED_CHARS } from './dream-protocol.js'
export { readService, hasMethod } from './host.js'
export { createProbeChain, PROBE_STAGES, probeNote } from './probe.js'
export { createAssetChain, ASSET_STAGES, ASSET_THRESHOLD, assetNote } from './asset.js'
