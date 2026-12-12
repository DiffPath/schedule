// ========================================================================
// Case log reader - opens Epic's password-protected .xlsx export in the
// browser and returns its first sheet's cells as text, as Excel shows them.
// ========================================================================
//
// Used by the Excel add-in (taskpane.html). Everything happens on this
// computer: the file is read from disk, unlocked with the browser's own
// cryptography (Web Crypto) and unzipped with its own decompressor. Nothing
// is sent anywhere - this file makes no network calls at all. No libraries.
//
// Formats (Microsoft's MS-OFFCRYPTO spec): a password-protected .xlsx is a
// compound file holding EncryptionInfo and EncryptedPackage; the package,
// once decrypted, is the ordinary .xlsx (a zip). Both kinds Excel writes
// are handled - Agile (Excel 2010 on) and Standard (Excel 2007) - plus an
// unprotected .xlsx. Old .xls files aren't.
//
// Also runs in Node (18+) for testing: module.exports = CaseLog.

(function (root) {
    'use strict';

    class LogError extends Error {}
    const WRONG_PASSWORD = 'Wrong password: that isn\'t the password the file was exported with.';

    // -- Bytes ---------------------------------------------------------------
    function concat(parts) {
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let o = 0;
        parts.forEach(p => { out.set(p, o); o += p.length; });
        return out;
    }
    function le32(n) {
        const a = new Uint8Array(4);
        new DataView(a.buffer).setUint32(0, n, true);
        return a;
    }
    function utf16le(s) {
        const a = new Uint8Array(s.length * 2);
        for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a[2 * i] = c & 255; a[2 * i + 1] = c >> 8; }
        return a;
    }
    // Cut to len bytes, or fill up to len with pad.
    function fit(bytes, len, pad) {
        if (bytes.length >= len) return bytes.slice(0, len);
        const out = new Uint8Array(len).fill(pad);
        out.set(bytes);
        return out;
    }
    function same(a, b) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    }
    function base64(s) {
        const bin = atob(String(s || '').replace(/\s+/g, ''));
        const a = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
        return a;
    }
    function view(b) { return new DataView(b.buffer, b.byteOffset, b.byteLength); }
    const utf8 = new TextDecoder('utf-8');

    // -- Compound file (the wrapper around an encrypted workbook) ------------
    const END = 0xFFFFFFFA;     // sector numbers from here up end a chain
    function readCompound(b) {
        const sig = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        if (b.length < 512 || !sig.every((x, i) => b[i] === x)) return null;
        const v = view(b), u32 = o => v.getUint32(o, true);
        const secSize = 1 << v.getUint16(0x1E, true), miniSize = 1 << v.getUint16(0x20, true);
        const nFat = u32(0x2C), dirStart = u32(0x30), cutoff = u32(0x38), miniFatStart = u32(0x3C);
        const at = n => (n + 1) * secSize;
        const damaged = () => new LogError('The file is damaged and can\'t be opened.');

        const fatSecs = [];
        for (let i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(u32(0x4C + i * 4));
        for (let d = u32(0x44), guard = 0; fatSecs.length < nFat && d < END; guard++) {
            if (guard > 10000 || at(d) + secSize > b.length) throw damaged();
            const per = secSize / 4 - 1;
            for (let i = 0; i < per && fatSecs.length < nFat; i++) fatSecs.push(u32(at(d) + i * 4));
            d = u32(at(d) + per * 4);
        }
        const fat = [];
        fatSecs.forEach(s => {
            if (at(s) + secSize > b.length) throw damaged();
            for (let i = 0; i < secSize / 4; i++) fat.push(u32(at(s) + i * 4));
        });
        const chain = (start, table) => {
            const out = [], seen = new Set();
            for (let s = start; s < END; s = table[s]) {
                if (seen.has(s) || s >= table.length) throw damaged();
                seen.add(s); out.push(s);
            }
            return out;
        };
        const gather = (secs, from, size, len) => {
            const out = new Uint8Array(secs.length * size);
            secs.forEach((s, i) => out.set(from.subarray(s * size, (s + 1) * size), i * size));
            return len === undefined ? out : out.subarray(0, len);
        };
        // Regular sectors start one sector in (the header fills sector "-1").
        const big = (start, len) => gather(chain(start, fat).map(s => s + 1), b, secSize, len);

        const dir = big(dirStart), entries = [];
        for (let o = 0; o + 128 <= dir.length; o += 128) {
            const e = view(dir.subarray(o, o + 128));
            const type = e.getUint8(0x42), nameLen = e.getUint16(0x40, true);
            if (!type) continue;
            let name = '';
            for (let i = 0; i < nameLen / 2 - 1 && i < 32; i++) name += String.fromCharCode(e.getUint16(i * 2, true));
            entries.push({ name, type, start: e.getUint32(0x74, true), size: e.getUint32(0x78, true) });
        }
        const rootEntry = entries.find(e => e.type === 5);
        let mini = null, miniFat = null;
        return {
            stream(name) {
                const e = entries.find(x => x.type === 2 && x.name === name);
                if (!e) return null;
                if (e.size >= cutoff) return big(e.start, e.size);
                if (!mini) {
                    if (!rootEntry) throw damaged();
                    mini = big(rootEntry.start, rootEntry.size);
                    const mf = big(miniFatStart), mv = view(mf);
                    miniFat = [];
                    for (let i = 0; i + 4 <= mf.length; i += 4) miniFat.push(mv.getUint32(i, true));
                }
                return gather(chain(e.start, miniFat), mini, miniSize, e.size);
            },
        };
    }

    // -- Cryptography (Web Crypto) ------------------------------------------
    const subtle = () => {
        const c = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
        if (!c || !c.subtle) throw new LogError('This browser can\'t unlock files (no Web Crypto). Use Edge or Chrome.');
        return c.subtle;
    };
    const HASHES = { SHA1: 'SHA-1', 'SHA-1': 'SHA-1', SHA256: 'SHA-256', 'SHA-256': 'SHA-256',
        SHA384: 'SHA-384', 'SHA-384': 'SHA-384', SHA512: 'SHA-512', 'SHA-512': 'SHA-512' };
    function hashName(n) {
        const h = HASHES[String(n || '').toUpperCase()];
        if (!h) throw new LogError('The file uses a kind of encryption this can\'t open (hash ' + n + ').');
        return h;
    }
    async function hash(alg, ...parts) {
        return new Uint8Array(await subtle().digest(alg, concat(parts)));
    }

    // The password is hashed 50,000-100,000 times. Web Crypto is async, and
    // that many awaits takes seconds, so SHA-512 and SHA-1 (what Excel uses)
    // are also done here, synchronously; other hashes fall back to Web Crypto.
    // Checked against Web Crypto by the tests.
    const SHA512 = (() => {
        // Constants from their definition (FIPS 180-4): fractional parts of
        // the cube roots of the first 80 primes, square roots of the first 8.
        const primes = [];
        for (let n = 2; primes.length < 80; n++) if (primes.every(p => n % p)) primes.push(n);
        const iroot = (x, k) => {
            let r = BigInt(Math.floor(Math.pow(Number(x), 1 / k)));
            for (let i = 0; i < 200; i++) {
                const next = ((BigInt(k) - 1n) * r + x / (r ** BigInt(k - 1))) / BigInt(k);
                if (next === r) break;
                r = next;
            }
            while (r ** BigInt(k) > x) r--;
            while ((r + 1n) ** BigInt(k) <= x) r++;
            return r;
        };
        const words = (list, k) => {
            const out = new Uint32Array(list.length * 2);
            list.forEach((p, i) => {
                const v = iroot(BigInt(p) << BigInt(64 * k), k) & 0xFFFFFFFFFFFFFFFFn;
                out[2 * i] = Number(v >> 32n); out[2 * i + 1] = Number(v & 0xFFFFFFFFn);
            });
            return out;
        };
        return { K: words(primes, 3), H: words(primes.slice(0, 8), 2) };
    })();
    function sha512(msg) {
        const K = SHA512.K, H = SHA512.H.slice();
        const len = msg.length, total = Math.ceil((len + 17) / 128) * 128;
        const m = new Uint8Array(total);
        m.set(msg); m[len] = 0x80;
        const mv = new DataView(m.buffer);
        mv.setUint32(total - 8, Math.floor(len / 0x20000000)); mv.setUint32(total - 4, (len * 8) >>> 0);
        const W = new Uint32Array(160);
        for (let off = 0; off < total; off += 128) {
            for (let i = 0; i < 32; i++) W[i] = mv.getUint32(off + i * 4);
            for (let i = 16; i < 80; i++) {
                const xh = W[2 * i - 30], xl = W[2 * i - 29], yh = W[2 * i - 4], yl = W[2 * i - 3];
                // s0 = rotr1 ^ rotr8 ^ shr7 ; s1 = rotr19 ^ rotr61 ^ shr6
                const s0h = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
                const s0l = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
                const s1h = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
                const s1l = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
                let lo = (s0l >>> 0) + (s1l >>> 0) + W[2 * i - 13] + W[2 * i - 31];
                const hi = (s0h >>> 0) + (s1h >>> 0) + W[2 * i - 14] + W[2 * i - 32] + Math.floor(lo / 4294967296);
                W[2 * i] = hi >>> 0; W[2 * i + 1] = lo >>> 0;
            }
            let ah = H[0], al = H[1], bh = H[2], bl = H[3], ch = H[4], cl = H[5], dh = H[6], dl = H[7];
            let eh = H[8], el = H[9], fh = H[10], fl = H[11], gh = H[12], gl = H[13], hh = H[14], hl = H[15];
            for (let i = 0; i < 80; i++) {
                // S1 = rotr14 ^ rotr18 ^ rotr41 (e) ; S0 = rotr28 ^ rotr34 ^ rotr39 (a)
                const S1h = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
                const S1l = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
                const chh = (eh & fh) ^ (~eh & gh), chl = (el & fl) ^ (~el & gl);
                let t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + K[2 * i + 1] + W[2 * i + 1];
                const t1h = (hh >>> 0) + (S1h >>> 0) + (chh >>> 0) + K[2 * i] + W[2 * i] + Math.floor(t1l / 4294967296);
                t1l >>>= 0;
                const S0h = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
                const S0l = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
                const mjh = (ah & bh) ^ (ah & ch) ^ (bh & ch), mjl = (al & bl) ^ (al & cl) ^ (bl & cl);
                const t2l = (S0l >>> 0) + (mjl >>> 0);
                const t2h = (S0h >>> 0) + (mjh >>> 0) + Math.floor(t2l / 4294967296);
                hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
                let sl = (dl >>> 0) + t1l;
                eh = ((dh >>> 0) + (t1h >>> 0) + Math.floor(sl / 4294967296)) >>> 0; el = sl >>> 0;
                dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
                sl = t1l + (t2l >>> 0);
                ah = ((t1h >>> 0) + (t2h >>> 0) + Math.floor(sl / 4294967296)) >>> 0; al = sl >>> 0;
            }
            const add = [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl];
            for (let i = 0; i < 16; i += 2) {
                const lo = H[i + 1] + (add[i + 1] >>> 0);
                H[i] = (H[i] + (add[i] >>> 0) + Math.floor(lo / 4294967296)) >>> 0; H[i + 1] = lo >>> 0;
            }
        }
        const out = new Uint8Array(64), ov = new DataView(out.buffer);
        for (let i = 0; i < 16; i++) ov.setUint32(i * 4, H[i]);
        return out;
    }
    function sha1(msg) {
        const H = new Uint32Array([0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0]);
        const len = msg.length, total = Math.ceil((len + 9) / 64) * 64;
        const m = new Uint8Array(total);
        m.set(msg); m[len] = 0x80;
        const mv = new DataView(m.buffer);
        mv.setUint32(total - 8, Math.floor(len / 0x20000000)); mv.setUint32(total - 4, (len * 8) >>> 0);
        const W = new Uint32Array(80);
        for (let off = 0; off < total; off += 64) {
            for (let i = 0; i < 16; i++) W[i] = mv.getUint32(off + i * 4);
            for (let i = 16; i < 80; i++) { const x = W[i - 3] ^ W[i - 8] ^ W[i - 14] ^ W[i - 16]; W[i] = (x << 1) | (x >>> 31); }
            let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4];
            for (let i = 0; i < 80; i++) {
                const f = i < 20 ? ((b & c) | (~b & d)) + 0x5A827999
                    : i < 40 ? (b ^ c ^ d) + 0x6ED9EBA1
                    : i < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8F1BBCDC
                    : (b ^ c ^ d) + 0xCA62C1D6;
                const t = (((a << 5) | (a >>> 27)) + f + e + W[i]) >>> 0;
                e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
            }
            H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e;
        }
        const out = new Uint8Array(20), ov = new DataView(out.buffer);
        for (let i = 0; i < 5; i++) ov.setUint32(i * 4, H[i]);
        return out;
    }
    const SYNC = { 'SHA-512': sha512, 'SHA-1': sha1 };
    // h0 = hash(salt + password); then count times h = hash(i + h).
    async function spin(alg, salt, password, count) {
        const f = SYNC[alg];
        let h = f ? f(concat([salt, utf16le(password)])) : await hash(alg, salt, utf16le(password));
        const buf = new Uint8Array(4 + h.length), bv = view(buf);
        for (let i = 0; i < count; i++) {
            if (!f) { h = await hash(alg, le32(i), h); continue; }
            bv.setUint32(0, i, true); buf.set(h, 4);
            h = f(buf);
        }
        return h;
    }
    async function aesKey(raw) {
        try {
            return await subtle().importKey('raw', raw, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
        } catch (e) {
            throw new LogError('The file uses a kind of encryption this browser can\'t open (AES-' + raw.length * 8 + ').');
        }
    }
    // AES-CBC without padding. Web Crypto always expects PKCS#7 padding, so
    // one extra block is added that decrypts to a full padding block (it is
    // the encryption of 16 x 0x10 chained from the last real block).
    async function cbcDecrypt(key, iv, data) {
        data = data.subarray(0, data.length - data.length % 16);
        if (!data.length) return new Uint8Array(0);
        const last = data.slice(data.length - 16);
        const pad = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: last }, key, new Uint8Array(16).fill(16))).subarray(0, 16);
        return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: iv.slice() }, key, concat([data, pad])));
    }
    // AES-ECB from CBC: block i of a CBC decryption is D(Ci) xor C(i-1).
    async function ecbDecrypt(key, data) {
        data = data.subarray(0, data.length - data.length % 16);
        const p = await cbcDecrypt(key, new Uint8Array(16), data);
        for (let i = 16; i < p.length; i++) p[i] ^= data[i - 16];
        return p;
    }
    function packageSize(pkg) {
        const v = view(pkg);
        return v.getUint32(0, true) + v.getUint32(4, true) * 4294967296;
    }

    // Agile encryption (MS-OFFCRYPTO 2.3.4.10-13): XML settings, a password
    // hashed spinCount times, an intermediate key wrapping the real one.
    const BLOCK_VERIFIER_INPUT = new Uint8Array([0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79]);
    const BLOCK_VERIFIER_VALUE = new Uint8Array([0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e]);
    const BLOCK_KEY = new Uint8Array([0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6]);
    function xmlTag(xml, tag) {
        const m = xml.match(new RegExp('<(?:[\\w.-]+:)?' + tag + '\\b([^>]*)>'));
        if (!m) throw new LogError('The file\'s encryption settings are missing (' + tag + ').');
        const a = {};
        m[1].replace(/([\w:.-]+)\s*=\s*"([^"]*)"/g, (_, k, val) => { a[k] = val; return ''; });
        return a;
    }
    async function agile(info, pkg, password) {
        const xml = utf8.decode(info.subarray(8));
        const kd = xmlTag(xml, 'keyData'), ek = xmlTag(xml, 'encryptedKey');
        [kd, ek].forEach(a => {
            if (String(a.cipherAlgorithm).toUpperCase() !== 'AES' || a.cipherChaining !== 'ChainingModeCBC') {
                throw new LogError('The file uses a kind of encryption this can\'t open (' + a.cipherAlgorithm + ' ' + a.cipherChaining + ').');
            }
        });
        const alg = hashName(ek.hashAlgorithm), salt = base64(ek.saltValue);
        const h = await spin(alg, salt, password, Number(ek.spinCount));
        const keyFor = async block => aesKey(fit(await hash(alg, h, block), Number(ek.keyBits) / 8, 0x36));
        const iv = fit(salt, Number(ek.blockSize), 0x36);

        const input = (await cbcDecrypt(await keyFor(BLOCK_VERIFIER_INPUT), iv, base64(ek.encryptedVerifierHashInput)))
            .subarray(0, Number(ek.saltSize));
        const expected = await hash(alg, input);
        const stored = await cbcDecrypt(await keyFor(BLOCK_VERIFIER_VALUE), iv, base64(ek.encryptedVerifierHashValue));
        if (!same(expected, stored.subarray(0, expected.length))) throw new LogError(WRONG_PASSWORD);

        const secret = (await cbcDecrypt(await keyFor(BLOCK_KEY), iv, base64(ek.encryptedKeyValue)))
            .subarray(0, Number(kd.keyBits) / 8);
        const key = await aesKey(secret), dataAlg = hashName(kd.hashAlgorithm), dataSalt = base64(kd.saltValue);
        const size = packageSize(pkg), body = pkg.subarray(8), parts = [];
        // 4096-byte segments, each with its own IV: hash(salt + segment no.).
        for (let o = 0, seg = 0; o < body.length; o += 4096, seg++) {
            const segIv = fit(await hash(dataAlg, dataSalt, le32(seg)), Number(kd.blockSize), 0x36);
            parts.push(await cbcDecrypt(key, segIv, body.subarray(o, o + 4096)));
        }
        return concat(parts).subarray(0, size);
    }

    // Standard encryption (MS-OFFCRYPTO 2.3.4.5-9): binary header, SHA-1
    // spun 50,000 times, AES-ECB.
    async function standard(info, pkg, password) {
        const v = view(info), u32 = o => v.getUint32(o, true);
        const flags = u32(4), headerSize = u32(8), h = 12;
        const algId = u32(h + 8), keyBits = u32(h + 16) || 128;
        if (!(flags & 0x20) || [0x660E, 0x660F, 0x6610].indexOf(algId) < 0) {
            throw new LogError('The file uses an old kind of encryption (RC4) this can\'t open.');
        }
        const vo = 12 + headerSize, saltSize = u32(vo);
        const salt = info.subarray(vo + 4, vo + 4 + saltSize);
        const encVerifier = info.subarray(vo + 4 + saltSize, vo + 20 + saltSize);
        const encVerifierHash = info.subarray(vo + 24 + saltSize, vo + 56 + saltSize);

        const hh = await spin('SHA-1', salt, password, 50000);
        const final = await hash('SHA-1', hh, le32(0));
        const derive = async c => {
            const buf = new Uint8Array(64).fill(c);
            for (let i = 0; i < final.length; i++) buf[i] ^= final[i];
            return hash('SHA-1', buf);
        };
        const key = await aesKey(concat([await derive(0x36), await derive(0x5c)]).subarray(0, keyBits / 8));
        const verifier = await ecbDecrypt(key, encVerifier);
        const verifierHash = await ecbDecrypt(key, encVerifierHash);
        if (!same(await hash('SHA-1', verifier), verifierHash.subarray(0, 20))) throw new LogError(WRONG_PASSWORD);
        return (await ecbDecrypt(key, pkg.subarray(8))).subarray(0, packageSize(pkg));
    }

    // The .xlsx (zip) inside, unlocked.
    async function unlock(bytes, password) {
        if (bytes[0] === 0x50 && bytes[1] === 0x4B) return bytes;     // not protected
        const cf = readCompound(bytes);
        if (!cf) throw new LogError('This isn\'t an Excel workbook (.xlsx).');
        const info = cf.stream('EncryptionInfo'), pkg = cf.stream('EncryptedPackage');
        if (!info || !pkg) throw new LogError('This is an old-style Excel file (.xls); export the log as .xlsx.');
        if (!password) throw new LogError('Type the password the log was exported with.');
        const major = view(info).getUint16(0, true), minor = view(info).getUint16(2, true);
        let out;
        if (major === 4 && minor === 4) out = await agile(info, pkg, password);
        else if (major >= 2 && major <= 4 && minor === 2) out = await standard(info, pkg, password);
        else throw new LogError('The file uses a kind of encryption this can\'t open (version ' + major + '.' + minor + ').');
        if (!(out[0] === 0x50 && out[1] === 0x4B)) throw new LogError(WRONG_PASSWORD);
        return out;
    }

    // -- Zip -------------------------------------------------------------------
    async function inflate(data) {
        if (typeof DecompressionStream === 'undefined') throw new LogError('This browser can\'t unzip files. Use Edge or Chrome.');
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    function readZip(b) {
        const v = view(b), u16 = o => v.getUint16(o, true), u32 = o => v.getUint32(o, true);
        let eocd = -1;
        for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (u32(i) === 0x06054b50) { eocd = i; break; }
        if (eocd < 0) throw new LogError('The workbook inside the file is damaged.');
        const files = {};
        for (let n = 0, p = u32(eocd + 16), count = u16(eocd + 10); n < count; n++) {
            if (u32(p) !== 0x02014b50) throw new LogError('The workbook inside the file is damaged.');
            const nameLen = u16(p + 28);
            const name = utf8.decode(b.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/').replace(/^\//, '').toLowerCase();
            files[name] = { method: u16(p + 10), size: u32(p + 20), local: u32(p + 42) };
            p += 46 + nameLen + u16(p + 30) + u16(p + 32);
        }
        return {
            async text(name) {
                const f = files[String(name).replace(/^\//, '').toLowerCase()];
                if (!f) return null;
                const start = f.local + 30 + u16(f.local + 26) + u16(f.local + 28);
                const data = b.subarray(start, start + f.size);
                if (f.method === 0) return utf8.decode(data);
                if (f.method === 8) return utf8.decode(await inflate(data));
                throw new LogError('The workbook inside the file is compressed in a way this can\'t read.');
            },
        };
    }

    // -- Workbook XML ------------------------------------------------------------
    // Tags may carry a namespace prefix (<x:c>), so every pattern allows one.
    const P = '(?:[\\w.-]+:)?';
    function elements(xml, tag) {      // [attributes, inner text] for each <tag>
        const re = new RegExp('<' + P + tag + '\\b([^>]*?)(?:/>|>([\\s\\S]*?)</' + P + tag + '>)', 'g');
        const out = [];
        let m;
        while ((m = re.exec(xml))) out.push({ attrs: attrs(m[1]), inner: m[2] || '' });
        return out;
    }
    function attrs(s) {
        const a = {};
        String(s || '').replace(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, (_, k, d, q) => { a[k] = unescapeXml(d !== undefined ? d : q); return ''; });
        return a;
    }
    function attr(a, local) {          // an attribute by its name without prefix
        if (a[local] !== undefined) return a[local];
        const k = Object.keys(a).find(x => x.split(':').pop() === local);
        return k ? a[k] : undefined;
    }
    function unescapeXml(s) {
        return String(s).replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e) => {
            const l = e.toLowerCase();
            if (l[0] === '#') return String.fromCodePoint(l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
            return { lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' }[l];
        });
    }
    // Excel writes some characters as _xHHHH_ (a line break's CR as _x000D_).
    function unescapeExcel(s) {
        return s.replace(/_x005F(_x[0-9A-Fa-f]{4}_)|_x([0-9A-Fa-f]{4})_/g, (m, lit, hex) => lit || String.fromCharCode(parseInt(hex, 16)));
    }
    function textOf(inner) {           // the <t> runs of a string, phonetic runs left out
        const body = inner.replace(new RegExp('<' + P + 'rPh\\b[\\s\\S]*?</' + P + 'rPh>', 'g'), '');
        return unescapeExcel(elements(body, 't').map(t => unescapeXml(t.inner)).join(''));
    }
    function relations(xml) {          // Id -> { target, type }
        const out = {};
        if (xml) elements(xml, 'Relationship').forEach(r => { out[r.attrs.Id] = { target: r.attrs.Target, type: r.attrs.Type || '' }; });
        return out;
    }
    function resolve(base, target) {   // a relationship target, from the folder of base
        if (target[0] === '/') return target.slice(1);
        const parts = base.split('/').slice(0, -1);
        target.split('/').forEach(p => { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); });
        return parts.join('/');
    }
    function relsPath(path) {
        const i = path.lastIndexOf('/');
        return path.slice(0, i + 1) + '_rels/' + path.slice(i + 1) + '.rels';
    }
    function colIndex(ref) {
        const m = /^([A-Z]+)/i.exec(ref || '');
        if (!m) return -1;
        let n = 0;
        for (const ch of m[1].toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
        return n - 1;
    }

    // -- Numbers as Excel shows them ------------------------------------------
    const BUILTIN_FORMATS = {
        0: 'General', 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00',
        12: '# ?/?', 13: '# ??/??', 14: 'm/d/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM',
        19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'm/d/yyyy h:mm', 37: '#,##0 ;(#,##0)',
        38: '#,##0 ;[Red](#,##0)', 39: '#,##0.00;(#,##0.00)', 40: '#,##0.00;[Red](#,##0.00)', 45: 'mm:ss',
        46: '[h]:mm:ss', 47: 'mmss.0', 48: '##0.0E+0', 49: '@',
    };
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    function general(n) {
        if (Number.isInteger(n) && Math.abs(n) < 1e11) return String(n);
        if (n !== 0 && (Math.abs(n) >= 1e11 || Math.abs(n) < 1e-9)) return n.toExponential(5).replace(/\.?0+e/, 'E').replace(/E([+-])(\d)$/, 'E$10$2');
        return String(Number(n.toPrecision(10)));
    }
    function formatNumber(n, code, date1904) {
        const section = String(code || 'General').split(';')[n < 0 && String(code).indexOf(';') > 0 ? 1 : 0];
        const bare = section.replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, '');
        if (/^general$/i.test(bare.trim()) || !bare.trim()) return general(n);
        if (/[dmyhs]/i.test(bare) && !/[0#?]/.test(bare.replace(/s\.0+/i, ''))) return formatDate(n, section, date1904);
        if (/^@$/.test(bare.trim())) return general(n);
        const neg = n < 0 && String(code).indexOf(';') < 0;
        let v = Math.abs(n);
        const pct = bare.indexOf('%') >= 0;
        if (pct) v *= 100;
        if (/E[+-]/i.test(bare)) {
            const d = (bare.split('.')[1] || '').replace(/E.*/i, '').length;
            return (neg ? '-' : '') + v.toExponential(d).toUpperCase().replace(/E([+-])(\d)$/, 'E$10$2');
        }
        const dec = (/\.([0#?]+)/.exec(bare) || ['', ''])[1].length;
        let s = v.toFixed(dec);
        if (/[0#?],[0#?]/.test(bare)) {
            const [i, f] = s.split('.');
            s = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f !== undefined ? '.' + f : '');
        }
        const prefix = (/^[^0#?]*/.exec(section.replace(/\[[^\]]*\]/g, '')) || [''])[0].replace(/["\\_*]./g, m => m[0] === '"' || m[0] === '\\' ? m[1] : '').replace(/"/g, '');
        return (neg ? '-' : '') + (/[$€£]/.test(prefix) ? prefix.replace(/[^$€£]/g, '') : '') + s + (pct ? '%' : '');
    }
    function formatDate(n, section, date1904) {
        const ms = Math.round((n + (date1904 ? 1462 : 0) - 25569) * 86400000);
        const d = new Date(ms);
        if (isNaN(d.getTime())) return general(n);
        const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), wd = d.getUTCDay();
        let h = d.getUTCHours(), mi = d.getUTCMinutes(), s = d.getUTCSeconds();
        const ampm = /AM\/PM|A\/P/i.test(section);
        const pad = (x, w) => String(x).padStart(w, '0');
        const tokens = section.match(/"[^"]*"|\\.|\[[^\]]*\]|AM\/PM|A\/P|y+|m+|d+|h+|s+|0+|./gi) || [];
        let out = '', lastWasHour = false;
        tokens.forEach((t, i) => {
            const l = t.toLowerCase();
            if (t[0] === '"') { out += t.slice(1, -1); return; }
            if (t[0] === '\\') { out += t[1]; return; }
            if (t[0] === '[') {
                if (/^\[h+\]$/i.test(t)) { out += pad(Math.floor(n * 24), t.length - 2); lastWasHour = true; }
                return;
            }
            if (/^am\/pm$/.test(l)) { out += h < 12 ? 'AM' : 'PM'; return; }
            if (/^a\/p$/.test(l)) { out += h < 12 ? 'A' : 'P'; return; }
            if (l[0] === 'y') { out += l.length <= 2 ? pad(Y % 100, 2) : String(Y); return; }
            if (l[0] === 'd') {
                out += l.length === 1 ? D : l.length === 2 ? pad(D, 2) : l.length === 3 ? DAYS[wd].slice(0, 3) : DAYS[wd];
                return;
            }
            if (l[0] === 'h') { const hh = ampm ? (h % 12 || 12) : h; out += l.length > 1 ? pad(hh, 2) : hh; lastWasHour = true; return; }
            if (l[0] === 'm') {
                const next = tokens.slice(i + 1).find(x => /^[a-z]/i.test(x) && !/^am\/pm$|^a\/p$/i.test(x));
                const isMinute = l.length <= 2 && (lastWasHour || (next && next[0].toLowerCase() === 's'));
                if (isMinute) out += l.length > 1 ? pad(mi, 2) : mi;
                else out += l.length === 1 ? M + 1 : l.length === 2 ? pad(M + 1, 2) : l.length === 3 ? MONTHS[M].slice(0, 3) : l.length === 5 ? MONTHS[M][0] : MONTHS[M];
                lastWasHour = false;
                return;
            }
            if (l[0] === 's') { out += l.length > 1 ? pad(s, 2) : s; lastWasHour = false; return; }
            if (t === '_' || t === '*') return;
            out += t;
        });
        return out;
    }

    // -- The first sheet with anything on it, as text ----------------------------
    async function readSheet(xlsx) {
        const zip = readZip(xlsx);
        const top = relations(await zip.text('_rels/.rels'));
        const docRel = Object.values(top).find(r => /\/officeDocument$/.test(r.type));
        const wbPath = docRel ? resolve('', docRel.target) : 'xl/workbook.xml';
        const wbXml = await zip.text(wbPath);
        if (!wbXml) throw new LogError('The file has no workbook in it.');
        const wbRels = relations(await zip.text(relsPath(wbPath)));
        const relOf = type => Object.values(wbRels).find(r => new RegExp('/' + type + '$').test(r.type));
        const pr = elements(wbXml, 'workbookPr')[0];
        const date1904 = !!pr && /^(1|true)$/i.test(attr(pr.attrs, 'date1904') || '');

        const sstRel = relOf('sharedStrings');
        const sstXml = await zip.text(sstRel ? resolve(wbPath, sstRel.target) : 'xl/sharedStrings.xml');
        const strings = sstXml ? elements(sstXml, 'si').map(si => textOf(si.inner)) : [];

        const stylesRel = relOf('styles');
        const stylesXml = await zip.text(stylesRel ? resolve(wbPath, stylesRel.target) : 'xl/styles.xml');
        const formats = Object.assign({}, BUILTIN_FORMATS), xfFormats = [];
        if (stylesXml) {
            elements(stylesXml, 'numFmt').forEach(f => { formats[attr(f.attrs, 'numFmtId')] = attr(f.attrs, 'formatCode'); });
            const cellXfs = elements(stylesXml, 'cellXfs')[0];
            if (cellXfs) elements(cellXfs.inner, 'xf').forEach(x => xfFormats.push(Number(attr(x.attrs, 'numFmtId') || 0)));
        }

        const sheets = elements(wbXml, 'sheet');
        for (const sh of sheets) {
            const rel = wbRels[attr(sh.attrs, 'id')];
            if (!rel) continue;
            const xml = await zip.text(resolve(wbPath, rel.target));
            if (!xml) continue;
            const rows = [];
            let r = -1;
            elements(xml, 'row').forEach(row => {
                const rn = Number(attr(row.attrs, 'r'));
                r = rn > 0 ? rn - 1 : r + 1;
                let c = -1;
                elements(row.inner, 'c').forEach(cell => {
                    const ref = attr(cell.attrs, 'r');
                    c = ref ? colIndex(ref) : c + 1;
                    const t = attr(cell.attrs, 't') || 'n';
                    const vEl = elements(cell.inner, 'v')[0];
                    const v = vEl ? unescapeXml(vEl.inner) : '';
                    let text = '';
                    if (t === 's') text = strings[Number(v)] || '';
                    else if (t === 'inlineStr') { const is = elements(cell.inner, 'is')[0]; text = is ? textOf(is.inner) : ''; }
                    else if (t === 'str' || t === 'e') text = unescapeExcel(v);
                    else if (t === 'b') text = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : v;
                    else if (t === 'd') text = v;
                    else if (v !== '') {
                        const n = Number(v);
                        const fmt = formats[xfFormats[Number(attr(cell.attrs, 's') || 0)] || 0];
                        text = isFinite(n) ? formatNumber(n, fmt, date1904) : v;
                    }
                    text = text.replace(/\r\n?/g, '\n');
                    if (text === '') return;
                    while (rows.length <= r) rows.push([]);
                    rows[r][c] = text;
                });
            });
            const width = rows.reduce((w, row) => Math.max(w, row.length), 0);
            if (!width) continue;
            return {
                sheet: attr(sh.attrs, 'name') || '',
                rows: rows.map(row => { const out = []; for (let i = 0; i < width; i++) out.push(row[i] || ''); return out; }),
            };
        }
        throw new LogError('The case log is empty.');
    }

    // Read a case log: its bytes (ArrayBuffer or Uint8Array) and the export
    // password. Returns { sheet, rows } - rows is text, padded to one width.
    async function read(data, password) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        return readSheet(await unlock(bytes, String(password || '')));
    }

    const CaseLog = { read, unlock, LogError, _sha512: sha512, _sha1: sha1 };
    if (typeof module !== 'undefined' && module.exports) module.exports = CaseLog;
    else root.CaseLog = CaseLog;
})(typeof self !== 'undefined' ? self : this);
