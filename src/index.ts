import * as close from './core/close';
import * as backoff from './core/backoff';
import * as keepalive from './core/keepalive';
import * as ackWatch from './core/ack-watch';
import * as offlineDrain from './core/offline-drain';
import * as version from './core/version';
import * as fingerprint from './identity/fingerprint';

// lines
export { Line, defaultTransport, kindOf } from './line/line';
export type { LineOptions, LineEvents, LineInfo, LineState, SendOptions, CallOptions, MessageContext, ContentKind } from './line/line';
export type { PostStatusOptions, CreateGroupOptions } from './line/line';
export type { PollOptions, EventDetails, ExtraSendOptions, ReactionEvent, EditEvent, DeleteEvent, PollVoteEvent, EventAnswerEvent, AddedMembers } from './line/line';
export type { QueuedMessage } from './line/outbox';
export type { DisappearingTime } from './line/disappearing';
export type { Person, PollState, EventState, EventAnswer, ScheduledMessage } from './line/interactions';
export type { StatusUpdate, StatusDeleted, StatusKind } from './line/statuses';
export type { VoiceCall, VoiceCallState } from './voip/calls';
export type { AudioCodec } from './voip/codec';
export * from './line/line-manager';
export type { Middleware, MiddlewareContext } from './line/middleware';
export { Chat, SentMessage, AckTracker, TimeoutError, AckError, textOf, type AckStage, type MessageMatcher, type WaitOptions } from './line/automation';

// building blocks
export * from './auth/file-auth-state';
export { importSession, sqliteStore, type MaybePromise, type SessionStore, type SqliteDatabase } from './auth/session-store';
export { BufferJSON } from './auth/buffer-json';
export * from './core/ttl-cache';
export * from './store/message-store';
export * from './journal/inbound-journal';
export * from './telemetry/conn-log';
export * from './send/send-guard';
export * from './send/naturalness';
export * from './net/proxy-agent';
export * from './transport/transport';
export type { PasskeyAnswer, PasskeyOptions, PasskeyRequest } from './transport/passkey-answer';
export { createNativeTransport, type NativeTransportOptions } from './transport/native';
export * from './trace/bus';
export * from './trace/exporters';
export { WacableError, type WacableErrorOptions } from './util/errors';
export { renderQr, qrMatrix } from './util/qr';
export { createLogger, type LogLevel } from './util/logger';
export type { Logger, LogFn } from './util/logger';

export { VersionStore, fetchWaWebVersion } from './core/version';
export { CloseReason } from './core/close';
export { identityForPhone } from './identity/fingerprint';

/** The Signal protocol layer (MIT): sessions, curve, records. */
export * as signal from './signal/index';

/** Call (VoIP) building blocks: media keys, RTP/RTCP, STUN, signaling stanzas. */
export * as voip from './voip/index';

/** Lower-level modules, for custom pipelines. */
export const core = { close, backoff, keepalive, ackWatch, offlineDrain, version, fingerprint };
