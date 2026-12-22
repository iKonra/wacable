import type { proto } from '../WAProto/index.js';
import type { BinaryNode } from '../WABinary/index.js';
export declare const MESSAGE_UNSCHEDULE = 32;
export declare const sealScheduledMessage: (message: proto.IMessage) => { revealKey: Buffer; revealKeyId: string; wrapped: proto.Message };
export declare const openScheduledMessage: (sealed: { encIv?: Uint8Array | null; encPayload?: Uint8Array | null }, revealKey: Uint8Array, outerSecret?: Uint8Array | null) => proto.IMessage;
export declare const scheduledMetaNode: (revealKeyId: string, schedule?: { at: number; revealKey: Uint8Array }) => BinaryNode;
