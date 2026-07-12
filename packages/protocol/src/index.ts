/**
 * @fluxgate/protocol — versioned, provider-agnostic protocol for FluxGate.
 *
 * Protocol id: "fluxgate/1.0". Breaking changes bump the major and must ship
 * with a migration note in docs/protocol.md.
 */
export const PROTOCOL_VERSION = 'fluxgate/1.0';

export * from './errors.js';
export * from './capability.js';
export * from './context.js';
export * from './tool.js';
export * from './task.js';
export * from './events.js';
export * from './usage.js';
export * from './manifest.js';
export * from './connection.js';
export * from './credential.js';
export * from './run.js';
export * from './provider.js';
export * from './jsonSchema.js';
