import { promisify } from 'util';
import { inflate } from 'zlib';
import * as constants from './constants.js';
import { jidEncode, WAJIDDomains } from './jid-utils.js';
const inflatePromise = promisify(inflate);
export const decompressingIfRequired = async (buffer) => {
    if (2 & buffer.readUInt8()) {
        buffer = await inflatePromise(buffer.slice(1));
    }
    else {
        // nodes with no compression have a 0x00 prefix, we remove that
        buffer = buffer.slice(1);
    }
    return buffer;
};
/** Real nodes are a few levels deep; this only stops a hostile frame from exhausting the stack. */
const MAX_DEPTH = 256;
/**
 * Decodes one node. Every frame the client receives goes through here, so the
 * reader is a plain object passed to module-level functions instead of a set
 * of closures rebuilt for every node.
 */
export const decodeDecompressedBinaryNode = (buffer, opts, indexRef = { index: 0 }, depth = 0) => {
    const r = {
        buf: buffer,
        index: indexRef.index,
        TAGS: opts.TAGS,
        SINGLE: opts.SINGLE_BYTE_TOKENS,
        DOUBLE: opts.DOUBLE_BYTE_TOKENS
    };
    try {
        return decodeNode(r, depth);
    }
    finally {
        indexRef.index = r.index;
    }
};
export const decodeBinaryNode = async (buff) => {
    const decompBuff = await decompressingIfRequired(buff);
    return decodeDecompressedBinaryNode(decompBuff, constants);
};
const checkEOS = (r, length) => {
    if (r.index + length > r.buf.length) {
        throw new Error('end of stream');
    }
};
const readByte = (r) => {
    checkEOS(r, 1);
    return r.buf[r.index++];
};
const readBytes = (r, n) => {
    checkEOS(r, n);
    const value = r.buf.slice(r.index, r.index + n);
    r.index += n;
    return value;
};
const readStringFromChars = (r, length) => {
    checkEOS(r, length);
    const value = r.buf.toString('utf-8', r.index, r.index + length);
    r.index += length;
    return value;
};
/** Big-endian, arithmetic rather than bit ops: a 4-byte length with the top bit set must stay positive. */
const readInt16 = (r) => {
    checkEOS(r, 2);
    const b = r.buf, i = r.index;
    r.index += 2;
    return (b[i] << 8) | b[i + 1];
};
const readInt32 = (r) => {
    checkEOS(r, 4);
    const b = r.buf, i = r.index;
    r.index += 4;
    return b[i] * 16777216 + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]);
};
const readInt20 = (r) => {
    checkEOS(r, 3);
    const b = r.buf, i = r.index;
    r.index += 3;
    return ((b[i] & 15) << 16) + (b[i + 1] << 8) + b[i + 2];
};
const C_0 = 48, C_A = 65, C_DASH = 45, C_DOT = 46;
const unpackHex = (value) => {
    if (value >= 0 && value < 16) {
        return value < 10 ? C_0 + value : C_A + value - 10;
    }
    throw new Error('invalid hex: ' + value);
};
const unpackNibble = (value) => {
    if (value >= 0 && value <= 9) {
        return C_0 + value;
    }
    switch (value) {
        case 10:
            return C_DASH;
        case 11:
            return C_DOT;
        case 15:
            return 0;
        default:
            throw new Error('invalid nibble: ' + value);
    }
};
const readPacked8 = (r, tag) => {
    let unpack;
    if (tag === r.TAGS.NIBBLE_8) {
        unpack = unpackNibble;
    }
    else if (tag === r.TAGS.HEX_8) {
        unpack = unpackHex;
    }
    else {
        throw new Error('unknown tag: ' + tag);
    }
    const startByte = readByte(r);
    const count = startByte & 127;
    const codes = new Array(count * 2);
    for (let i = 0; i < count; i++) {
        const curByte = readByte(r);
        codes[2 * i] = unpack((curByte & 0xf0) >> 4);
        codes[2 * i + 1] = unpack(curByte & 0x0f);
    }
    if (startByte >> 7 !== 0 && count > 0) {
        codes.length -= 1;
    }
    return String.fromCharCode.apply(null, codes);
};
const readListSize = (r, tag) => {
    const TAGS = r.TAGS;
    switch (tag) {
        case TAGS.LIST_EMPTY:
            return 0;
        case TAGS.LIST_8:
            return readByte(r);
        case TAGS.LIST_16:
            return readInt16(r);
        default:
            throw new Error('invalid tag for list size: ' + tag);
    }
};
const readJidPair = (r) => {
    const i = readString(r, readByte(r));
    const j = readString(r, readByte(r));
    if (j) {
        return (i || '') + '@' + j;
    }
    throw new Error('invalid jid pair: ' + i + ', ' + j);
};
const readAdJid = (r) => {
    const domainType = readByte(r);
    const device = readByte(r);
    const user = readString(r, readByte(r));
    let server = 's.whatsapp.net'; // default whatsapp server
    if (domainType === WAJIDDomains.LID) {
        server = 'lid';
    }
    else if (domainType === WAJIDDomains.HOSTED) {
        server = 'hosted';
    }
    else if (domainType === WAJIDDomains.HOSTED_LID) {
        server = 'hosted.lid';
    }
    return jidEncode(user, server, device);
};
const readFbJid = (r) => {
    const user = readString(r, readByte(r));
    const device = readInt16(r);
    const server = readString(r, readByte(r));
    return `${user}:${device}@${server}`;
};
const readInteropJid = (r) => {
    const user = readString(r, readByte(r));
    const device = readInt16(r);
    const integrator = readInt16(r);
    let server = 'interop';
    const beforeServer = r.index;
    try {
        server = readString(r, readByte(r));
    }
    catch (err) {
        r.index = beforeServer;
    }
    return `${integrator}-${user}:${device}@${server}`;
};
const getTokenDouble = (r, index1, index2) => {
    const dict = r.DOUBLE[index1];
    if (!dict) {
        throw new Error(`Invalid double token dict (${index1})`);
    }
    const value = dict[index2];
    if (typeof value === 'undefined') {
        throw new Error(`Invalid double token (${index2})`);
    }
    return value;
};
const readString = (r, tag) => {
    const SINGLE = r.SINGLE;
    if (tag >= 1 && tag < SINGLE.length) {
        return SINGLE[tag] || '';
    }
    const TAGS = r.TAGS;
    switch (tag) {
        case TAGS.DICTIONARY_0:
        case TAGS.DICTIONARY_1:
        case TAGS.DICTIONARY_2:
        case TAGS.DICTIONARY_3:
            return getTokenDouble(r, tag - TAGS.DICTIONARY_0, readByte(r));
        case TAGS.LIST_EMPTY:
            return '';
        case TAGS.BINARY_8:
            return readStringFromChars(r, readByte(r));
        case TAGS.BINARY_20:
            return readStringFromChars(r, readInt20(r));
        case TAGS.BINARY_32:
            return readStringFromChars(r, readInt32(r));
        case TAGS.JID_PAIR:
            return readJidPair(r);
        case TAGS.FB_JID:
            return readFbJid(r);
        case TAGS.INTEROP_JID:
            return readInteropJid(r);
        case TAGS.AD_JID:
            return readAdJid(r);
        case TAGS.HEX_8:
        case TAGS.NIBBLE_8:
            return readPacked8(r, tag);
        default:
            throw new Error('invalid string with tag: ' + tag);
    }
};
const decodeNode = (r, depth) => {
    if (depth > MAX_DEPTH) {
        throw new Error('node nesting too deep');
    }
    const TAGS = r.TAGS;
    const listSize = readListSize(r, readByte(r));
    const header = readString(r, readByte(r));
    if (!listSize || !header.length) {
        throw new Error('invalid node');
    }
    const attrs = {};
    let data;
    // read the attributes in
    const attributesLength = (listSize - 1) >> 1;
    for (let i = 0; i < attributesLength; i++) {
        const key = readString(r, readByte(r));
        const value = readString(r, readByte(r));
        attrs[key] = value;
    }
    if (listSize % 2 === 0) {
        const tag = readByte(r);
        if (tag === TAGS.LIST_EMPTY || tag === TAGS.LIST_8 || tag === TAGS.LIST_16) {
            const size = readListSize(r, tag);
            data = [];
            for (let i = 0; i < size; i++) {
                data.push(decodeNode(r, depth + 1));
            }
        }
        else {
            switch (tag) {
                case TAGS.BINARY_8:
                    data = readBytes(r, readByte(r));
                    break;
                case TAGS.BINARY_20:
                    data = readBytes(r, readInt20(r));
                    break;
                case TAGS.BINARY_32:
                    data = readBytes(r, readInt32(r));
                    break;
                default:
                    data = readString(r, tag);
                    break;
            }
        }
    }
    return {
        tag: header,
        attrs,
        content: data
    };
};
