/**
 * Scheduled messages. The message travels at once, encrypted with a one-off
 * key; at the chosen time WhatsApp hands that key to the recipients.
 * Ported from Baileys 7.3.0 (MIT, see NOTICE).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { proto } from '../WAProto/index.js';
import { WacableError as Boom } from '../../util/errors.js';
import { aesDecryptGCM, aesEncryptGCM } from './crypto.js';
import { normalizeMessageContent } from './messages.js';
const NO_AAD = new Uint8Array(0);
const SCHEDULABLE = new Set(['conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage']);
/** WAWebProtobufsE2E ProtocolMessage.Type.MESSAGE_UNSCHEDULE */
export const MESSAGE_UNSCHEDULE = 32;
/** The chat already has as many scheduled messages as WhatsApp allows. */
export const SCHEDULED_MESSAGE_LIMIT_NACK_CODE = 419;
export const sealScheduledMessage = (message) => {
    const content = normalizeMessageContent(message);
    const kinds = Object.keys(content || {}).filter(k => k !== 'messageContextInfo' && content[k] !== null && content[k] !== undefined);
    if (kinds.length !== 1 || !SCHEDULABLE.has(kinds[0]) || message.viewOnceMessage || content[kinds[0]].viewOnce) {
        throw new Boom('Only a text, an image or a video can be scheduled', { statusCode: 400 });
    }
    const revealKey = randomBytes(32);
    const revealKeyId = randomUUID();
    const encIv = randomBytes(12);
    const messageSecret = message.messageContextInfo?.messageSecret?.length ? message.messageContextInfo.messageSecret : randomBytes(32);
    const inner = { ...message, messageContextInfo: { ...message.messageContextInfo, messageSecret } };
    const encPayload = aesEncryptGCM(proto.Message.encode(inner).finish(), revealKey, encIv, NO_AAD);
    return {
        revealKey,
        revealKeyId,
        wrapped: proto.Message.create({
            conditionalRevealMessage: { conditionalRevealMessageType: 1, encIv, encPayload, revealKeyId },
            messageContextInfo: { messageSecret }
        })
    };
};
export const openScheduledMessage = ({ encIv, encPayload }, revealKey, outerSecret) => {
    if (revealKey?.length !== 32 || encIv?.length !== 12 || !(encPayload?.length > 16)) {
        throw new Boom('Invalid scheduled message', { statusCode: 400 });
    }
    let inner = proto.Message.decode(aesDecryptGCM(encPayload, revealKey, encIv, NO_AAD));
    const child = inner.associatedChildMessage?.message;
    if (child) {
        inner = { ...child, messageContextInfo: inner.messageContextInfo };
    }
    if (outerSecret?.length && !inner.messageContextInfo?.messageSecret?.length) {
        inner.messageContextInfo = { ...inner.messageContextInfo, messageSecret: outerSecret };
    }
    return inner;
};
/** With `schedule` it schedules; with only the key id it cancels. */
export const scheduledMetaNode = (revealKeyId, schedule) => ({
    tag: 'meta',
    attrs: { type: 'scheduled_message', ...(schedule ? { st: String(schedule.at) } : {}) },
    content: [{ tag: 'key', attrs: { rkid: revealKeyId }, ...(schedule ? { content: schedule.revealKey } : {}) }]
});
