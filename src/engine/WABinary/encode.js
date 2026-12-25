import * as constants from './constants.js';
import { jidDecode } from './jid-utils.js';
/**
 * Encodes a binary node into one growable Buffer. Every frame the client sends
 * goes through here, so the hot paths avoid per-node closures and per-byte
 * array pushes: binary content is copied in one `set`, strings are written in
 * place as UTF-8.
 */
export const encodeBinaryNode = (node, opts = constants, buffer = [0]) => {
    const w = new Writer(estimateSize(node) + buffer.length);
    for (const b of buffer) {
        w.byte(b);
    }
    encodeNode(w, node, opts.TAGS, tokenMapFor(opts.TOKEN_MAP));
    return w.finish();
};
/** Token lookups as a Map of own keys: a plain object would answer "constructor" or "__proto__" with a prototype member. */
const tokenMaps = new WeakMap();
const tokenMapFor = (TOKEN_MAP) => {
    let map = tokenMaps.get(TOKEN_MAP);
    if (!map) {
        map = new Map(Object.entries(TOKEN_MAP));
        tokenMaps.set(TOKEN_MAP, map);
    }
    return map;
};
/** A first guess at the frame size, so most frames never grow the buffer. */
const estimateSize = (node) => {
    const content = node?.content;
    if (content instanceof Uint8Array) {
        return content.length + 64;
    }
    if (Array.isArray(content)) {
        return 256 + content.length * 64;
    }
    return 128;
};
const AD_JID_SERVERS = new Set(['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid']);
/** 0 to 255, no sign, spaces or leading zeros. */
const AD_DEVICE = /^(?:0|[1-9]\d{0,2})$/;
/**
 * The parts of a JID, only when its compact form reads back as the same text.
 * Anything else that merely looks like one (a name with an @, a device above
 * 255) goes as plain text instead of arriving changed.
 */
const losslessJid = (str) => {
    const at = str.indexOf('@');
    if (at < 0) {
        return undefined;
    }
    const jid = jidDecode(str);
    if (!jid?.server || str.indexOf('@', at + 1) !== -1) {
        return undefined;
    }
    if (jid.device === undefined) {
        return `${jid.user}@${jid.server}` === str ? jid : undefined;
    }
    const parts = str.slice(0, at).split(':');
    const readsBack = AD_JID_SERVERS.has(jid.server) && parts.length === 2 && !parts[0].includes('_') && AD_DEVICE.test(parts[1]) && jid.device <= 255;
    return readsBack ? jid : undefined;
};
class Writer {
    constructor(size) {
        this.buf = Buffer.allocUnsafe(size);
        this.pos = 0;
    }
    ensure(n) {
        const need = this.pos + n;
        if (need > this.buf.length) {
            let size = this.buf.length * 2;
            while (size < need) {
                size *= 2;
            }
            const grown = Buffer.allocUnsafe(size);
            this.buf.copy(grown, 0, 0, this.pos);
            this.buf = grown;
        }
    }
    byte(value) {
        this.ensure(1);
        this.buf[this.pos++] = value & 0xff;
    }
    bytes(src) {
        this.ensure(src.length);
        this.buf.set(src, this.pos);
        this.pos += src.length;
    }
    utf8(str, length) {
        this.ensure(length);
        this.pos += this.buf.write(str, this.pos, length, 'utf8');
    }
    finish() {
        const out = Buffer.allocUnsafe(this.pos);
        this.buf.copy(out, 0, 0, this.pos);
        return out;
    }
}
const writeByteLength = (w, TAGS, length) => {
    if (length >= 4294967296) {
        throw new Error('string too large to encode: ' + length);
    }
    if (length >= 1 << 20) {
        w.byte(TAGS.BINARY_32);
        w.byte(length >>> 24);
        w.byte(length >>> 16);
        w.byte(length >>> 8);
        w.byte(length);
    }
    else if (length >= 256) {
        w.byte(TAGS.BINARY_20);
        w.byte((length >> 16) & 0x0f);
        w.byte(length >> 8);
        w.byte(length);
    }
    else {
        w.byte(TAGS.BINARY_8);
        w.byte(length);
    }
};
const writeStringRaw = (w, TAGS, str) => {
    const length = Buffer.byteLength(str, 'utf8');
    writeByteLength(w, TAGS, length);
    w.utf8(str, length);
};
const writeListStart = (w, TAGS, listSize) => {
    if (listSize === 0) {
        w.byte(TAGS.LIST_EMPTY);
    }
    else if (listSize < 256) {
        w.byte(TAGS.LIST_8);
        w.byte(listSize);
    }
    else {
        w.byte(TAGS.LIST_16);
        w.byte(listSize >> 8);
        w.byte(listSize);
    }
};
const C_0 = 48, C_9 = 57, C_A = 65, C_F = 70, C_a = 97, C_f = 102, C_DASH = 45, C_DOT = 46;
const packNibble = (str, i) => {
    if (i >= str.length) {
        return 15; // padding '\0'
    }
    const c = str.charCodeAt(i);
    if (c === C_DASH) {
        return 10;
    }
    if (c === C_DOT) {
        return 11;
    }
    if (c === 0) {
        return 15;
    }
    if (c >= C_0 && c <= C_9) {
        return c - C_0;
    }
    throw new Error(`invalid byte for nibble "${str[i]}"`);
};
const packHex = (str, i) => {
    if (i >= str.length) {
        return 15; // padding '\0'
    }
    const c = str.charCodeAt(i);
    if (c >= C_0 && c <= C_9) {
        return c - C_0;
    }
    if (c >= C_A && c <= C_F) {
        return 10 + c - C_A;
    }
    if (c >= C_a && c <= C_f) {
        return 10 + c - C_a;
    }
    if (c === 0) {
        return 15;
    }
    throw new Error(`Invalid hex char "${str[i]}"`);
};
const writePackedBytes = (w, TAGS, str, nibble) => {
    if (str.length > TAGS.PACKED_MAX) {
        throw new Error('Too many bytes to pack');
    }
    w.byte(nibble ? TAGS.NIBBLE_8 : TAGS.HEX_8);
    let roundedLength = Math.ceil(str.length / 2.0);
    if (str.length % 2 !== 0) {
        roundedLength |= 128;
    }
    w.byte(roundedLength);
    const pack = nibble ? packNibble : packHex;
    for (let i = 0; i < str.length; i += 2) {
        w.byte((pack(str, i) << 4) | pack(str, i + 1));
    }
};
const isNibble = (str, TAGS) => {
    if (!str || str.length > TAGS.PACKED_MAX) {
        return false;
    }
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (!(c >= C_0 && c <= C_9) && c !== C_DASH && c !== C_DOT) {
            return false;
        }
    }
    return true;
};
const isHex = (str, TAGS) => {
    if (!str || str.length > TAGS.PACKED_MAX) {
        return false;
    }
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (!(c >= C_0 && c <= C_9) && !(c >= C_A && c <= C_F)) {
            return false;
        }
    }
    return true;
};
const writeJid = (w, TAGS, tokens, { domainType, device, user, server }) => {
    if (typeof device !== 'undefined') {
        w.byte(TAGS.AD_JID);
        w.byte(domainType || 0);
        w.byte(device || 0);
        writeString(w, TAGS, tokens, user);
    }
    else {
        w.byte(TAGS.JID_PAIR);
        if (user.length) {
            writeString(w, TAGS, tokens, user);
        }
        else {
            w.byte(TAGS.LIST_EMPTY);
        }
        writeString(w, TAGS, tokens, server);
    }
};
const writeString = (w, TAGS, tokens, str) => {
    if (str === undefined || str === null) {
        w.byte(TAGS.LIST_EMPTY);
        return;
    }
    if (str === '') {
        writeStringRaw(w, TAGS, str);
        return;
    }
    const token = tokens.get(str);
    if (token !== undefined) {
        if (typeof token.dict === 'number') {
            w.byte(TAGS.DICTIONARY_0 + token.dict);
        }
        w.byte(token.index);
    }
    else if (isNibble(str, TAGS)) {
        writePackedBytes(w, TAGS, str, true);
    }
    else if (isHex(str, TAGS)) {
        writePackedBytes(w, TAGS, str, false);
    }
    else {
        const decodedJid = losslessJid(str);
        if (decodedJid) {
            writeJid(w, TAGS, tokens, decodedJid);
        }
        else {
            writeStringRaw(w, TAGS, str);
        }
    }
};
const isChild = (item) => item && (item.tag || item instanceof Uint8Array || typeof item === 'string');
const encodeNode = (w, { tag, attrs, content }, TAGS, tokens) => {
    if (!tag) {
        throw new Error('Invalid node: tag cannot be undefined');
    }
    // The list size must count exactly the attributes written: numbers are sent
    // as their decimal string, any other non-string value is left out.
    const keys = attrs ? Object.keys(attrs) : [];
    const values = [];
    for (const key of keys) {
        const value = attrs[key];
        if (typeof value === 'string') {
            values.push(key, value);
        }
        else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint') {
            values.push(key, String(value));
        }
    }
    writeListStart(w, TAGS, values.length + 1 + (typeof content !== 'undefined' ? 1 : 0));
    writeString(w, TAGS, tokens, tag);
    for (let i = 0; i < values.length; i++) {
        writeString(w, TAGS, tokens, values[i]);
    }
    if (typeof content === 'string') {
        writeString(w, TAGS, tokens, content);
    }
    else if (content instanceof Uint8Array) {
        writeByteLength(w, TAGS, content.length);
        w.bytes(content);
    }
    else if (Array.isArray(content)) {
        const children = content.filter(isChild);
        writeListStart(w, TAGS, children.length);
        for (const item of children) {
            encodeNode(w, item, TAGS, tokens);
        }
    }
    else if (typeof content === 'undefined') {
        // do nothing
    }
    else {
        throw new Error(`invalid children for header "${tag}": ${content} (${typeof content})`);
    }
};
