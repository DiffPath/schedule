// ========================================================================
// Split cases - Office Script for the "Case Assignment" workbook
// (Excel on the web, on the hospital's Office 365).
// ========================================================================
//
// Case lists hold case numbers, which are PHI, so they're split here and
// never reach the scheduling app. The app publishes what the split needs -
// who's working, their services and shares, the case types - and this
// script fetches it through the app's caseApi function. It sends back only
// each person's minutes and case counts for the day (the running ahead /
// behind totals). No case numbers leave the workbook.
//
// Sheets: Cases (paste Epic's case log at A1), Assignments (the result),
// Settings (B1 = caseApi address, B2 = key).
//
// Paste the case log at Cases!A1, over the label there (or the automation
// pastes it below the label, at A2), and click "Split cases"; Cases is
// cleared for the next list. Assignments can't be
// changed by hand (the director, Nov 2026): the split is the split. The
// same list pasted again gives the same split and replaces its record
// instead of counting it twice.
//
// A case Epic already shows assigned (Assigned Users - frozens and EBUS,
// read by whoever did them) keeps that pathologist. Its minutes count in
// their day, so the rest of the list evens out around it. If they aren't
// working that day it stays theirs but is left out of the split and the
// record. (The director, Dec 2026.)
//
// CDH (the director, Dec 2026): on days CDH is in one of the Delnor sheet's
// slots, Delnor and CDH together take one full-time pathologist's share of
// the day (the app sets the shares: a third with two of ours), half each,
// or all of it to CDH when no one from Delnor signed up. CDH may take the
// types ticked for CDH or for Delnor; Delnor's half is picked first, from
// Delnor's types, then CDH's from what's left. All of CDH's cases go to
// its one pathologist.
//
// The rules are the app's (case-distribution.js), ported line for line:
// cdBuildCases, cdDistribute, cdDealDelnor, cdTotals. Change both together.

interface TeamMember {
    id: string; name: string; short: string; epic: string;
    svcIds: string[]; svc: string; share: number; locum: boolean; delnor: boolean; cdh: boolean;
}
interface CaseType {
    id: string; name: string; match: string;
    minutes: number; addMinutes: number | null; slides: number | null; codes: string[];
    services: { [sid: string]: number | boolean } | null;
    readers: { [pid: string]: boolean } | null;
    delnor: boolean;
    cdh: boolean;       // may go to CDH (the app also sets it for Delnor's types)
}
interface Constants {
    cptMinutes: { [code: string]: number[] }; cptFloor: { [code: string]: number };
    cptSlides: { [code: string]: number }; defaultSlides: number;
    rvu: { [code: string]: number[] };
    stainRe: string; addonRe: string; chargeRe: string; accRe: string;
    slideRange: number[]; carry: number; delnorFraction: number; dealTries: number;
}
interface Settings { defaultMinutes: number; slideEffect: number; fnaCellBlockMinutes: number; }
interface DayData {
    date: string; publishedAt: number;
    team: TeamMember[]; types: CaseType[]; services: { id: string; short: string }[];
    settings: Settings; constants: Constants;
    balances: { [id: string]: number };
    // The record named by ?skip=, left out of balances: each person's
    // minutes - fair share in it. Added back when this is a different list.
    skipped: { [id: string]: number } | null;
}
interface Part { name: string; code: string | null; units: number; type: CaseType | null; minutes: number; via: string; }
interface SplitCase {
    key: string; id: string; cat: string; parts: Part[]; slides: number | null; seq: number;
    minutes: number; label: string; detail: string;
    readers: Set<string> | null; services: Set<string>[] | null; delnorOK: boolean; cdhOK: boolean;
    assigned: string | null; note: string; shared: string;
    preset: Preset | null;
}
// Who Epic already shows on the case: a working team member (id), or
// someone who isn't working that day (id null; kept, left out of the split).
interface Preset { id: string | null; short: string; epic: string; }
interface EpicUser { last: string; first: string; role: string; }
// The cases keepTogether may move, among whom, and how even it must stay.
interface RunPlan {
    free: SplitCase[];
    eligible: Map<SplitCase, string[]>;
    people: string[];
    weight: (c: SplitCase) => number;
    base: { [id: string]: number };     // load before any case (the carry)
    target: { [id: string]: number };   // an even day
    tol: { [id: string]: number };      // how far from it runs may leave someone
}
// Neighbours together may leave someone this much further from an even
// day than the plain split did: 5% of their day (at least 10 minutes);
// Delnor's people, Split Delnor's 10% of an even share (at least 0.75 RVU).
const RUN_TOL = 0.05, RUN_TOL_MIN = 10;
const RUN_TOL_RVU = 0.10, RUN_TOL_RVU_MIN = 0.75;
interface Cols { id: number; proto: number; charge: number; cat: number; slides: number; assigned: number; }
interface Totals { minutes: { [id: string]: number }; expected: { [id: string]: number }; cases: { [id: string]: number }; }

// -- The rules (pure: no Excel) ------------------------------------------
class Splitter {
    day: DayData;
    types: CaseType[];
    stainRe: RegExp; addonRe: RegExp; chargeRe: RegExp; accRe: RegExp;
    svcShort: { [id: string]: string };
    matchCache: Map<string, CaseType | null>;
    cases: SplitCase[];

    constructor(day: DayData) {
        this.day = day;
        this.types = day.types;
        const k = day.constants;
        this.stainRe = new RegExp(k.stainRe);
        this.addonRe = new RegExp(k.addonRe);
        this.chargeRe = new RegExp(k.chargeRe, 'i');
        this.accRe = new RegExp(k.accRe, 'i');
        this.svcShort = {};
        day.services.forEach(s => { this.svcShort[s.id] = s.short; });
        this.matchCache = new Map<string, CaseType | null>();
        this.cases = [];
    }

    norm(s: string): string { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
    escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    phrases(t: CaseType): string[] {
        return String(t.match || t.name || '').split(/[;\n]/).map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
    }
    // The type whose phrase matches the text as whole words; the longest wins.
    matchType(text: string): CaseType | null {
        const t = String(text || '').toLowerCase();
        if (!t) return null;
        const hit = this.matchCache.get(t);
        if (hit !== undefined) return hit;
        let best: CaseType | null = null, bestLen = 0;
        this.types.forEach(type => {
            this.phrases(type).forEach(ph => {
                if (ph.length <= bestLen) return;
                const re = new RegExp('(^|[^a-z0-9])' + this.escapeRe(ph) + '($|[^a-z0-9])');
                if (re.test(t)) { best = type; bestLen = ph.length; }
            });
        });
        this.matchCache.set(t, best);
        return best;
    }
    serviceTiers(obj: { [sid: string]: number | boolean } | null): Set<string>[] | null {
        if (!obj) return null;
        const t1 = new Set<string>(), t2 = new Set<string>();
        Object.keys(obj).forEach(sid => {
            const v = obj[sid];
            if (v === 2) t2.add(sid);
            else if (v) t1.add(sid);
        });
        if (!t1.size && t2.size) return [t2, new Set<string>()];
        return t1.size ? [t1, t2] : null;
    }
    setOf(obj: { [k: string]: boolean } | null): Set<string> | null {
        const keys = obj ? Object.keys(obj).filter(k => obj[k]) : [];
        return keys.length ? new Set<string>(keys.map(k => String(k))) : null;
    }
    svcNames(set: Set<string>): string {
        return Array.from(set).map(s => this.svcShort[s] || s).join(' / ');
    }

    // -- Parsing (cdParseTable's cleaning, cdDropTitleRows, cdGuessCols) --
    cleanRows(raw: string[][]): string[][] {
        const clean = raw.map(r => r.map(c => String(c === undefined || c === null ? '' : c).replace(/\r\n?/g, '\n').split('\n')
            .map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l.length > 0).join('\n')))
            .filter(r => r.some(c => c.length > 0));
        const width = clean.reduce((w, r) => Math.max(w, r.length), 0);
        clean.forEach(r => { while (r.length < width) r.push(''); });
        return clean;
    }
    dropTitleRows(rows: string[][]): string[][] {
        const isHead = (r: string[]) => r.some(c => /^(case|accession)\b/i.test(c));
        const hasAcc = (r: string[]) => !!r && r.some(c => this.accRe.test(c.split('\n')[0]));
        for (let i = 0; i < Math.min(rows.length - 1, 10); i++) {
            if (isHead(rows[i]) && hasAcc(rows[i + 1])) return i ? rows.slice(i) : rows;
            if (hasAcc(rows[i])) break;
        }
        return rows;
    }
    looksLikeHeader(rows: string[][]): boolean {
        if (rows.length < 2) return false;
        return !rows[0].some(c => /\d/.test(c)) && rows[1].some(c => /\d/.test(c));
    }
    guessCols(rows: string[][], hasHeader: boolean): Cols {
        const width = rows.length ? rows[0].length : 0;
        const headers: string[] = [];
        for (let i = 0; i < width; i++) headers.push(hasHeader ? rows[0][i] || ('Column ' + i) : 'Column ' + i);
        const data = (hasHeader ? rows.slice(1) : rows).slice(0, 200);
        const used = new Set<number>();
        const pick = (re: RegExp, test: ((c: string) => boolean) | null): number => {
            let i = hasHeader ? headers.findIndex((h, j) => !used.has(j) && re.test(h)) : -1;
            if (i < 0 && test) {
                i = headers.findIndex((_, j) => !used.has(j) && data.length > 0
                    && data.filter(r => test(r[j])).length / data.length >= 0.6);
            }
            if (i >= 0) used.add(i);
            return i;
        };
        const id = pick(/accession|case\s*(#|no\b|num|number|id\b)|^case$/i, c => this.accRe.test(c));
        const charge = pick(/charge|cpt|billing/i, c => c.split('\n').some(l => this.chargeRe.test(l)));
        const proto = pick(/protocol|specimen|part|procedure|description/i, null);
        const cat = pick(/case\s*type|category/i, null);
        const slides = pick(/slide/i, null);
        const assigned = pick(/assigned|pathologist|\buser/i, null);
        return { id, proto, charge, cat, slides, assigned };
    }

    // -- Minutes --
    partMinutes(pt: Part): number {
        const k = this.day.constants;
        const units = Math.max(1, pt.units || 1);
        let first: number, add: number;
        if (pt.type) {
            first = Number(pt.type.minutes) || 0;
            const a = pt.type.addMinutes === null ? NaN : Number(pt.type.addMinutes);
            add = Number.isFinite(a) ? a : first;
            pt.via = 'type';
        } else if (pt.code && k.cptMinutes[pt.code]) {
            first = k.cptMinutes[pt.code][0];
            add = k.cptMinutes[pt.code][1];
            pt.via = 'cpt';
        } else {
            first = add = this.day.settings.defaultMinutes;
            pt.via = 'default';
        }
        if (pt.code && k.cptFloor[pt.code]) first = Math.max(first, k.cptFloor[pt.code]);
        return first + (units - 1) * add;
    }
    // A case type's "First" minutes count once per case: further lines of
    // the same type are more units of it, at "Additional" (a marrow bills
    // Bone Marrow Aspirate and Bone Marrow Biopsy, one marrow; the director,
    // Nov 2026). The line with the most minutes keeps the first unit.
    firstOncePerType(parts: Part[]): void {
        const byType = new Map<string, Part[]>();
        parts.forEach(pt => {
            if (!pt.type) return;
            const list = byType.get(pt.type.id) || [];
            list.push(pt);
            byType.set(pt.type.id, list);
        });
        byType.forEach(list => {
            if (list.length < 2) return;
            const keep = list.reduce((a, b) => (b.minutes > a.minutes ? b : a));
            list.forEach(pt => {
                if (pt === keep || !pt.type) return;
                const a = pt.type.addMinutes === null ? NaN : Number(pt.type.addMinutes);
                const add = Number.isFinite(a) ? a : Number(pt.type.minutes) || 0;
                pt.minutes = Math.max(1, pt.units || 1) * add;
            });
        });
    }
    partSlides(pt: Part): number | null {
        const k = this.day.constants;
        const units = Math.max(1, pt.units || 1);
        if (pt.code && this.stainRe.test(pt.code)) return 0;
        if (pt.type) {
            const s = pt.type.slides;
            if (s === undefined || s === null || !Number.isFinite(Number(s))) return null;
            return Number(s) * units;
        }
        const s = pt.code && k.cptSlides[pt.code] !== undefined ? k.cptSlides[pt.code] : k.defaultSlides;
        return s * units;
    }
    slideFactor(slides: number | null, typical: number | null): number {
        const effect = this.day.settings.slideEffect;
        const k = this.day.constants;
        if (slides === null || typical === null || !(slides > 0) || !(typical > 0) || !effect) return 1;
        const f = Math.pow(slides / typical, effect);
        return Math.min(k.slideRange[1], Math.max(k.slideRange[0], f));
    }
    slideCount(cell: string): number | null {
        const v = String(cell || '').split('\n')[0].replace(/,/g, '').trim();
        return /^\d+$/.test(v) ? parseInt(v, 10) : null;
    }
    rowParts(r: string[], cols: Cols): Part[] {
        const parts: Part[] = [];
        const lines = (col: number): string[] => (col >= 0 && r[col]) ? r[col].split('\n').map(l => l.trim()).filter(l => l.length > 0) : [];
        lines(cols.charge).forEach(l => {
            const m = l.match(this.chargeRe);
            if (m) parts.push({ name: m[1].trim() || l, code: m[2], units: parseInt(m[3], 10) || 1, type: null, minutes: 0, via: '' });
            else parts.push({ name: l, code: null, units: 1, type: null, minutes: 0, via: '' });
        });
        const charged = new Set<string>(parts.map(pt => this.norm(pt.name)));
        lines(cols.proto).forEach(l => {
            if (!charged.has(this.norm(l))) { parts.push({ name: l, code: null, units: 1, type: null, minutes: 0, via: '' }); charged.add(this.norm(l)); }
        });
        return parts;
    }

    // -- Already assigned in Epic --
    // Epic's Assigned Users lines read "Last, First M., MD (Role)".
    epicUser(line: string): EpicUser {
        const m = line.match(/\(([^)]*)\)\s*$/);
        const role = m ? m[1].trim() : '';
        const bare = line.replace(/\([^)]*\)\s*$/, '').trim();
        const bits = bare.split(',').map(x => x.trim());
        if (bits.length > 1) return { last: bits[0], first: bits[1].split(' ')[0] || '', role };
        const words = bare.split(/\s+/).filter(x => x.length > 0);
        return { last: words.length ? words[words.length - 1] : '', first: words.length > 1 ? words[0] : '', role };
    }
    lastName(name: string): string {
        const words = String(name || '').replace(/^Dr\.?\s*/i, '').trim().split(/\s+/);
        return words[words.length - 1] || '';
    }
    // The working team member a line names: by last name (or what's typed
    // in Epic for them), then first name if two share it.
    teamMember(u: EpicUser): TeamMember | null {
        const key = this.norm(u.last);
        if (!key) return null;
        let hits = this.day.team.filter(w => this.norm(String(w.epic || '').split(',')[0]) === key || this.norm(this.lastName(w.name)) === key);
        if (hits.length > 1 && u.first) {
            const f = this.norm(u.first);
            const byFirst = hits.filter(w => this.norm(w.name).split(' ').indexOf(f) >= 0);
            if (byFirst.length) hits = byFirst;
        }
        return hits.length ? hits[0] : null;
    }
    // A Staff Pathologist line says whose case it is. Without one, the
    // pathologist on another line (say the Intraoperative Consultant who did
    // the frozen); a working one first. Lines for other roles are ignored.
    presetOf(lines: string[]): Preset | null {
        const users = lines.map(l => this.epicUser(l)).filter(u => u.last.length > 0);
        const staff = users.filter(u => /staff pathologist/i.test(u.role));
        const pool = staff.length ? staff : users.filter(u => !u.role || /patholog|consult/i.test(u.role));
        for (let i = 0; i < pool.length; i++) {
            const w = this.teamMember(pool[i]);
            if (w) return { id: w.id, short: w.short, epic: w.epic };
        }
        return pool.length ? { id: null, short: 'Dr. ' + pool[0].last, epic: pool[0].last } : null;
    }
    // Already assigned to someone not working that day: not in the split.
    outside(c: SplitCase): boolean { return !!c.preset && c.preset.id === null; }

    // -- Rows -> cases (cdBuildCases) --
    build(rawRows: string[][]): void {
        const rows = this.dropTitleRows(this.cleanRows(rawRows));
        this.cases = [];
        if (!rows.length) return;
        const hasHeader = this.looksLikeHeader(rows);
        const cols = this.guessCols(rows, hasHeader);
        if (cols.proto < 0 && cols.charge < 0) throw new Error('No specimen or charge column found in the pasted list.');
        const fnaType = this.matchType('fna'), cellBlockType = this.matchType('cell block');
        const fnaCbMin = fnaType && cellBlockType && fnaType !== cellBlockType ? this.day.settings.fnaCellBlockMinutes : 0;
        // A plain lymph node that is the case's only specimen is an excision
        // biopsy and gets worked up (2026: median 8 IHC; with a resection, 0),
        // so it is priced as the "Lymph node, on its own" type when the app
        // has one (the director, Dec 2026).
        const nodeType = this.matchType('lymph node'), loneNodeType = this.matchType('lymph node on its own');
        const loneNode = nodeType && loneNodeType && nodeType !== loneNodeType ? loneNodeType : null;

        interface Group { key: string; id: string; cat: string; parts: Part[]; slides: number | null; users: string[]; }
        const groups = new Map<string, Group>();
        (hasHeader ? rows.slice(1) : rows).forEach((r, i) => {
            const id = cols.id >= 0 ? r[cols.id].split('\n')[0] : '';
            const key = id ? 'id:' + id.toUpperCase() : 'row:' + i;
            if (!groups.has(key)) groups.set(key, { key, id: id || '', cat: '', parts: [], slides: null, users: [] });
            const g = groups.get(key) as Group;
            if (cols.cat >= 0 && r[cols.cat] && !g.cat) g.cat = r[cols.cat].replace(/\n/g, ' ');
            const s = cols.slides >= 0 ? this.slideCount(r[cols.slides]) : null;
            if (s !== null) g.slides = Math.max(g.slides || 0, s);
            if (cols.assigned >= 0 && r[cols.assigned]) {
                r[cols.assigned].split('\n').map(l => l.trim()).forEach(l => { if (l && g.users.indexOf(l) < 0) g.users.push(l); });
            }
            this.rowParts(r, cols).forEach(pt => g.parts.push(pt));
        });

        groups.forEach(g => {
            if (!g.parts.length) return;
            // One holder, so the loop's changes aren't lost to type narrowing.
            const acc: { minutes: number; routed: Part | null; readers: Set<string> | null; typical: number | null; stains: number } =
                { minutes: 0, routed: null, readers: null, typical: 0, stains: 0 };
            const narrow = (rs: Set<string> | null) => {
                if (!rs) return;
                const cur = acc.readers;
                acc.readers = cur ? new Set<string>(Array.from(cur).filter(x => rs.has(x))) : rs;
            };
            g.parts.forEach(pt => {
                pt.type = pt.code && (this.stainRe.test(pt.code) || this.addonRe.test(pt.code)) ? null : this.matchType(pt.name);
            });
            // Nothing else on the case but plain nodes (and 0-minute lines such as blocks).
            const specimens = g.parts.filter(pt => !!pt.type && Number((pt.type as CaseType).minutes) > 0);
            if (loneNode && specimens.length && specimens.every(pt => pt.type === nodeType)) {
                specimens.forEach(pt => { pt.type = loneNode; });
            }
            g.parts.forEach(pt => { pt.minutes = this.partMinutes(pt); });
            this.firstOncePerType(g.parts);
            g.parts.forEach(pt => {
                acc.minutes += pt.minutes;
                const ps = this.partSlides(pt);
                acc.typical = (acc.typical === null || ps === null) ? null : acc.typical + ps;
                if (pt.code && this.stainRe.test(pt.code)) acc.stains += Math.max(1, pt.units || 1);
                const r = acc.routed;
                if (pt.type && this.serviceTiers(pt.type.services) && (!r || pt.minutes > r.minutes)) acc.routed = pt;
                if (pt.type) narrow(this.setOf(pt.type.readers));
            });
            const catType = g.cat ? this.matchType(g.cat) : null;
            if (catType) narrow(this.setOf(catType.readers));
            let minutes = acc.minutes;
            const readers = acc.readers, typical = acc.typical, stains = acc.stains;
            const hasType = (t: CaseType) => g.parts.some(pt => !!pt.type && pt.type.id === t.id);
            const fnaCellBlock = fnaCbMin > 0 && fnaType && cellBlockType && hasType(fnaType) && hasType(cellBlockType) ? fnaCbMin : 0;
            minutes += fnaCellBlock;

            const weight = (pt: Part) => pt.type ? Number(pt.type.minutes) || 0 : pt.minutes;
            const labels: string[] = [];
            g.parts.slice().sort((a, b) => weight(b) - weight(a) || b.minutes - a.minutes).forEach(pt => {
                if (pt.minutes === 0) return;
                const l = pt.type ? pt.type.name : pt.name;
                if (labels.indexOf(l) < 0) labels.push(l);
            });
            const heSlides = g.slides === null ? null : Math.max(1, g.slides - stains);
            const factor = typical === null ? 1 : this.slideFactor(heSlides, typical);
            const r0 = acc.routed;
            const services = (r0 && r0.type && this.serviceTiers(r0.type.services))
                || (catType && this.serviceTiers(catType.services)) || null;
            const timed = g.parts.filter(pt => pt.minutes > 0 && !(pt.code && (this.stainRe.test(pt.code) || this.addonRe.test(pt.code))));
            this.cases.push({
                key: g.key, id: g.id, cat: g.cat, parts: g.parts, slides: g.slides, seq: 0,
                minutes: Math.round(minutes * factor * 10) / 10,
                label: labels.join(' + ') || g.parts[0].name,
                detail: g.parts.map(pt => pt.name + (pt.units > 1 ? ' x' + pt.units : '')).join('; '),
                readers, services,
                delnorOK: timed.length > 0 && timed.every(pt => !!pt.type && pt.type.delnor),
                cdhOK: timed.length > 0 && timed.every(pt => !!pt.type && (pt.type.cdh || pt.type.delnor)),
                assigned: null, note: '', shared: '',
                preset: this.presetOf(g.users),
            });
        });
        this.cases.forEach((c, i) => { c.seq = i + 1; });
    }

    // A short fingerprint of the list's case numbers (order aside). Stays in
    // the workbook: it seeds the Delnor deal and spots the same list again.
    listSig(): string {
        const ids = this.cases.map(c => String(c.id || c.key).toUpperCase()).sort().join('|');
        let h = 2166136261;
        for (let i = 0; i < ids.length; i++) { h ^= ids.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
        return h.toString(36) + '-' + this.cases.length;
    }

    caseRvu(c: SplitCase): number {
        const rvu = this.day.constants.rvu;
        return c.parts.reduce((s, pt) => {
            if (pt.code && this.stainRe.test(pt.code)) return s;
            const code = pt.code || (pt.type && pt.type.codes.length ? pt.type.codes[0] : null);
            const r = code ? rvu[code] : null;
            return s + (r ? r[0] * Math.max(1, pt.units || 1) : 0);
        }, 0);
    }

    // -- The distribution (cdDistribute) --
    distribute(): void {
        const working = this.day.team;
        // Each list is split on its own day: no one starts ahead or behind
        // from earlier lists (the director, Dec 2026). The running balance
        // is still recorded and shown in the app, just not worked off here.
        const load: { [id: string]: number } = {};
        working.forEach(w => { load[w.id] = 0; });
        const carry: { [id: string]: number } = {};
        working.forEach(w => { carry[w.id] = load[w.id]; });
        const ours = working.filter(w => !w.delnor && !w.cdh), delnor = working.filter(w => w.delnor);
        const cdh = working.filter(w => w.cdh);
        const away = (w: TeamMember) => w.delnor || w.cdh;
        const picked: SplitCase[] = [];

        const readersOf = (c: SplitCase): TeamMember[] => {
            const el = ours.filter(w => !c.readers || c.readers.has(w.id));
            if (el.length) return el;
            if (c.delnorOK && delnor.length) return delnor;
            if (c.cdhOK && cdh.length) return cdh;
            c.note = c.readers ? 'No reader for this case type is working' : 'No one is working';
            return el;
        };
        interface OnSvc { el: TeamMember[]; svc: Set<string>; }
        const onService = (c: SplitCase, el: TeamMember[]): OnSvc | null => {
            if (!c.services || !el.length || away(el[0])) return null;
            const first = c.services[0], backup = c.services[1];
            const on = (set: Set<string>) => el.filter(w => w.svcIds.some(id => set.has(id)));
            const firstEl = on(first);
            if (firstEl.length) return { el: firstEl, svc: first };
            const backupEl = backup.size ? on(backup) : [];
            if (backupEl.length) return { el: backupEl, svc: backup };
            c.note = 'No one on ' + this.svcNames(backup.size ? new Set<string>(Array.from(first).concat(Array.from(backup))) : first) + ' - shared with all';
            return null;
        };
        const score = (w: TeamMember, c: SplitCase) => (load[w.id] + c.minutes) / w.share;
        const lowest = (el: TeamMember[], c: SplitCase) => el.reduce((best, w) => (score(w, c) < score(best, c) - 1e-9 ? w : best));
        const give = (c: SplitCase, w: TeamMember) => { c.assigned = w.id; load[w.id] += c.minutes; };

        this.cases.forEach(c => { c.note = ''; c.shared = ''; c.assigned = null; });

        // Already assigned in Epic: theirs, and in their day's minutes.
        const byId: { [id: string]: TeamMember } = {};
        working.forEach(w => { byId[w.id] = w; });
        this.cases.forEach(c => {
            const p = c.preset;
            if (!p) return;
            if (p.id !== null && byId[p.id]) { give(c, byId[p.id]); c.note = 'Already assigned in Epic'; }
            else c.note = 'Already assigned in Epic to ' + p.short + ', not working today - left out of the split';
        });

        // Delnor's and CDH's parts of the day, by their shares of the team
        // (the app sets them: Delnor about a quarter; on CDH days the two
        // share one full-time pathologist's share).
        const dayMinutes = this.cases.filter(c => !this.outside(c)).reduce((t, c) => t + c.minutes, 0);
        const allShares = working.reduce((s, w) => s + w.share, 0) || 1;
        const partOf = (team: TeamMember[]) => dayMinutes * team.reduce((s, w) => s + w.share, 0) / allShares;
        const loadOf = (team: TeamMember[]) => team.reduce((t, w) => t + load[w.id], 0);
        if (delnor.length) {
            this.pickSendout(c => c.delnorOK, partOf(delnor), loadOf(delnor)).forEach(c => picked.push(c));
            const base = delnor.map(w => this.cases.filter(c => c.assigned === w.id).reduce((s, c) => s + this.caseRvu(c), 0));
            this.dealDelnor(picked, delnor, base).forEach(pair => give(pair.c, pair.w));
        }
        // CDH's, from what Delnor left: all to its one pathologist.
        if (cdh.length) {
            this.pickSendout(c => c.cdhOK && c.assigned === null, partOf(cdh), loadOf(cdh)).forEach(c => give(c, cdh[0]));
        }

        interface Todo { c: SplitCase; el: TeamMember[]; svc: OnSvc | null; }
        const todo: Todo[] = this.cases.filter(c => c.assigned === null && !c.preset)
            .map(c => { const el = readersOf(c); return { c, el, svc: onService(c, el) }; });

        const shareSum = ours.reduce((s, w) => s + w.share, 0);
        const ourMinutes = todo.filter(t => t.el.length > 0 && !away(t.el[0])).reduce((s, t) => s + t.c.minutes, 0);
        const evenDay = shareSum ? (ours.reduce((s, w) => s + load[w.id], 0) + ourMinutes) / shareSum : 0;

        todo.filter(t => !!t.svc).sort((a, b) => b.c.minutes - a.c.minutes || a.c.seq - b.c.seq).forEach(t => {
            const svc = t.svc as OnSvc;
            const w = lowest(svc.el, t.c);
            if ((load[w.id] + t.c.minutes / 2) / w.share <= evenDay) give(t.c, w);
            else t.c.shared = w.short + ' (' + this.svcNames(svc.svc) + ') already had a full day - shared';
        });

        const open = todo.filter(t => t.c.assigned === null && t.el.length > 0);
        open.slice()
            .sort((a, b) => (a.el.length - b.el.length) || (b.c.minutes - a.c.minutes))
            .forEach(t => give(t.c, lowest(t.el, t.c)));

        // Neighbours together: ours by minutes, around an even day...
        const oursOpen = open.filter(t => !away(t.el[0]));
        if (oursOpen.length && ours.length > 1) {
            const target: { [id: string]: number } = {}, tol: { [id: string]: number } = {};
            ours.forEach(w => {
                target[w.id] = evenDay * w.share;
                tol[w.id] = Math.max(RUN_TOL_MIN, RUN_TOL * evenDay * w.share);
            });
            const eligible = new Map<SplitCase, string[]>();
            oursOpen.forEach(t => eligible.set(t.c, t.el.map(w => w.id)));
            this.keepTogether({
                free: oursOpen.map(t => t.c), eligible, people: ours.map(w => w.id),
                weight: (c: SplitCase) => c.minutes, base: carry, target, tol,
            });
        }
        // ...and Delnor's quarter by work RVUs, as even as Split Delnor keeps them.
        const dealt = picked.filter(c => !c.preset);
        if (dealt.length && delnor.length > 1) {
            const ids = delnor.map(w => w.id);
            const rvuTotal = this.cases.filter(c => c.assigned !== null && ids.indexOf(c.assigned) >= 0)
                .reduce((s, c) => s + this.caseRvu(c), 0);
            const target: { [id: string]: number } = {}, tol: { [id: string]: number } = {}, zero: { [id: string]: number } = {};
            ids.forEach(id => {
                target[id] = rvuTotal / ids.length;
                tol[id] = Math.max(RUN_TOL_RVU_MIN, RUN_TOL_RVU * target[id]);
                zero[id] = 0;
            });
            const eligible = new Map<SplitCase, string[]>();
            dealt.forEach(c => eligible.set(c, ids));
            this.keepTogether({
                free: dealt, eligible, people: ids,
                weight: (c: SplitCase) => this.caseRvu(c), base: zero, target, tol,
            });
        }
    }

    // -- Which cases make Delnor's quarter (or CDH's part): neighbours
    // first (the director, Dec 2026; it was largest first) --
    // Delnor (CDH) may take a case only if all its timed specimens are
    // ticked types, so the list holds stretches of such cases side by side.
    // Whole stretches go first, the biggest first, while they fit (target +
    // tol); then, while it is short by more than tol, the run of neighbours
    // in what's left that brings it closest. Fewest stretches, so ours keep
    // longer runs too.
    pickSendout(may: (c: SplitCase) => boolean, target: number, have: number): SplitCase[] {
        const tol = Math.max(RUN_TOL_MIN, RUN_TOL * target);
        const ok = this.cases.map(c => may(c) && !c.preset);
        const taken = this.cases.map(() => false);
        const stretches = (): number[][] => {
            const out: number[][] = [];
            let cur: number[] = [];
            ok.forEach((y, i) => {
                if (y && !taken[i]) cur.push(i);
                else if (cur.length) { out.push(cur); cur = []; }
            });
            if (cur.length) out.push(cur);
            return out;
        };
        const mins = (ix: number[]) => ix.reduce((s, i) => s + this.cases[i].minutes, 0);
        stretches()
            .map(ix => ({ ix, m: mins(ix) }))
            .sort((a, b) => b.m - a.m || a.ix[0] - b.ix[0])
            .forEach(s => {
                if (have + s.m > target + tol) return;
                s.ix.forEach(i => { taken[i] = true; });
                have += s.m;
            });
        for (let round = 0; round < 50 && target - have > tol; round++) {
            let best: number[] | null = null, bestGap = Math.abs(target - have);
            stretches().forEach(ix => {
                for (let a = 0; a < ix.length; a++) {
                    let m = 0;
                    for (let b = a; b < ix.length; b++) {
                        m += this.cases[ix[b]].minutes;
                        const gap = Math.abs(target - have - m);
                        if (gap < bestGap - 1e-9) { bestGap = gap; best = ix.slice(a, b + 1); }
                    }
                }
            });
            const pick = best as number[] | null;
            if (!pick) break;
            pick.forEach(i => { taken[i] = true; });
            have += mins(pick);
        }
        return this.cases.filter((_c, i) => taken[i]);
    }

    // -- Neighbours together (the director, Dec 2026) --
    // Epic's list is assigned in order, and neighbouring cases often belong
    // together, so the cases the rules left open (not assigned in Epic, not
    // routed to a service, not moved between ours and Delnor) are rearranged
    // into runs of one person, in list order: each only to someone allowed
    // to read it, and no one ends more than `tol` further from an even day
    // than the plain split left them. Among arrangements within that: the
    // fewest changes of person down the list, then the most even.
    keepTogether(plan: RunPlan): void {
        const n = this.cases.length;
        const pos = new Map<SplitCase, number>();
        this.cases.forEach((c, i) => pos.set(c, i));
        const at = plan.free.map(c => pos.get(c) as number).sort((a, b) => a - b);
        const free = at.map(i => this.cases[i]);
        const elig = free.map(c => plan.eligible.get(c) as string[]);
        const inPlan: { [id: string]: boolean } = {};
        plan.people.forEach(id => { inPlan[id] = true; });
        const wt = this.cases.map(c => plan.weight(c));

        // Who has each case, as a token; anyone outside this plan is fixed.
        const who = this.cases.map((c, i) => c.assigned !== null ? c.assigned : c.preset ? 'x:' + c.preset.short : '#' + i);
        const loads = (tok: string[]): { [id: string]: number } => {
            const l: { [id: string]: number } = {};
            plan.people.forEach(id => { l[id] = plan.base[id] || 0; });
            tok.forEach((id, i) => { if (inPlan[id]) l[id] += wt[i]; });
            return l;
        };
        const start = loads(who);
        const allow: { [id: string]: number } = {};
        plan.people.forEach(id => { allow[id] = Math.max(plan.tol[id], Math.abs(start[id] - plan.target[id])) + 1e-6; });
        const over = (id: string, l: number) => Math.max(0, Math.abs(l - plan.target[id]) - allow[id]);
        const dev = (id: string, l: number) => (l - plan.target[id]) * (l - plan.target[id]);
        const switches = (tok: string[]) => tok.reduce((s, id, i) => s + (i > 0 && tok[i - 1] !== id ? 1 : 0), 0);
        const score = (tok: string[]): number[] => {
            const l = loads(tok);
            return [plan.people.reduce((s, id) => s + over(id, l[id]), 0), switches(tok), plan.people.reduce((s, id) => s + dev(id, l[id]), 0)];
        };
        const better = (a: number[], b: number[]) => a[0] < b[0] - 1e-9
            || (Math.abs(a[0] - b[0]) <= 1e-9 && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2] - 1e-6)));

        // Moves: one case to another person, or two cases trading people.
        // Taken while they improve the score, scoring only what they touch.
        const polish = (tok: string[]): void => {
            const l = loads(tok);
            const edges = (ks: number[]) => {
                let s = 0;
                const seen: { [k: number]: boolean } = {};
                ks.forEach(k => {
                    [k - 1, k].forEach(e => {
                        if (e < 0 || e >= n - 1 || seen[e]) return;
                        seen[e] = true;
                        if (tok[e] !== tok[e + 1]) s++;
                    });
                });
                return s;
            };
            const local = (ids: string[], ks: number[]): number[] => [
                ids.reduce((s, id) => s + over(id, l[id]), 0), edges(ks), ids.reduce((s, id) => s + dev(id, l[id]), 0)];
            const set = (i: number, id: string) => { l[tok[i]] -= wt[i]; tok[i] = id; l[id] += wt[i]; };
            for (let pass = 0; pass < 100; pass++) {
                let moved = false;
                for (let a = 0; a < at.length; a++) {
                    const i = at[a], from = tok[i];
                    elig[a].forEach(to => {
                        if (to === tok[i]) return;
                        const cur = tok[i], ids = [cur, to];
                        const before = local(ids, [i]);
                        set(i, to);
                        if (better(local(ids, [i]), before)) moved = true;
                        else set(i, cur);
                    });
                    for (let b = a + 1; b < at.length; b++) {
                        const j = at[b], x = tok[at[a]], y = tok[j];
                        if (x === y || elig[a].indexOf(y) < 0 || elig[b].indexOf(x) < 0) continue;
                        const ids = [x, y], ks = [at[a], j];
                        const before = local(ids, ks);
                        set(at[a], y); set(j, x);
                        if (better(local(ids, ks), before)) moved = true;
                        else { set(j, y); set(at[a], x); }
                    }
                    if (tok[i] !== from) moved = true;
                }
                if (!moved) break;
            }
        };

        // Two starts: the plain split, and runs laid down in list order
        // (keep the previous case's person while their day has room; else
        // the next case's; else whoever has the most room left, room for
        // cases only some may read held back). The better one is kept.
        const plain = who.slice();
        polish(plain);
        const runs = who.slice();
        at.forEach(i => { runs[i] = ''; });
        const room = loads(runs);
        plan.people.forEach(id => { room[id] = plan.target[id] - room[id]; });
        const held: { [id: string]: number } = {};
        plan.people.forEach(id => { held[id] = 0; });
        const narrow = (a: number) => elig[a].length < plan.people.length;
        at.forEach((i, a) => { if (narrow(a)) elig[a].forEach(id => { held[id] += wt[i] / elig[a].length; }); });
        at.forEach((i, a) => {
            if (narrow(a)) elig[a].forEach(id => { held[id] -= wt[i] / elig[a].length; });
            const fits = (id: string) => elig[a].indexOf(id) >= 0 && room[id] - held[id] - wt[i] / 2 >= 0;
            const prev = i > 0 ? runs[i - 1] : '', next = i < n - 1 ? runs[i + 1] : '';
            let pick = fits(prev) ? prev : fits(next) ? next : '';
            if (!pick) {
                pick = elig[a].reduce((best, id) => (room[id] - held[id]) / (plan.target[id] || 1)
                    > (room[best] - held[best]) / (plan.target[best] || 1) + 1e-9 ? id : best);
            }
            runs[i] = pick;
            room[pick] -= wt[i];
        });
        polish(runs);

        const best = better(score(runs), score(plain)) ? runs : plain;
        at.forEach(i => { this.cases[i].assigned = best[i]; });
    }

    // -- Delnor's cases among Delnor's pathologists (cdDealDelnor) --
    random(seedText: string): () => number {
        let a = 2166136261;
        for (let i = 0; i < seedText.length; i++) { a ^= seedText.charCodeAt(i); a = Math.imul(a, 16777619) >>> 0; }
        return () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }
    shuffle<T>(list: T[], rand: () => number): T[] {
        for (let i = list.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            const tmp = list[i]; list[i] = list[j]; list[j] = tmp;
        }
        return list;
    }
    // base: each person's RVUs already theirs (cases assigned in Epic).
    dealDelnor(cases: SplitCase[], people: TeamMember[], base: number[]): { c: SplitCase; w: TeamMember }[] {
        if (!cases.length) return [];
        if (people.length === 1) return cases.map(c => ({ c, w: people[0] }));
        const rvu = new Map<SplitCase, number>();
        cases.forEach(c => rvu.set(c, this.caseRvu(c)));
        const weight = (c: SplitCase) => (rvu.get(c) as number) + 0.01;
        const rand = this.random(this.listSig() + '|' + this.day.date + '|' + people.map(w => w.id).join(','));
        const spread = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
        let best: { score: number[]; mine: SplitCase[][] } | null = null;
        for (let t = 0; t < this.day.constants.dealTries; t++) {
            const order = this.shuffle(cases.slice(), rand).sort((a, b) => weight(b) - weight(a));
            const prefer = this.shuffle(people.map((_, i) => i), rand);
            const tot = base.slice();
            const mine: SplitCase[][] = people.map(() => []);
            order.forEach(c => {
                const i = prefer.reduce((a, b) => (tot[b] < tot[a] - 1e-9 ? b : a));
                mine[i].push(c);
                tot[i] += weight(c);
            });
            for (let step = 0; step < 200; step++) {
                const hi = tot.indexOf(Math.max(...tot)), lo = tot.indexOf(Math.min(...tot));
                const gap = tot[hi] - tot[lo];
                const found: { move: { a: SplitCase; b: SplitCase | null; d: number } | null; left: number } = { move: null, left: gap - 1e-6 };
                mine[hi].forEach(a => {
                    const d = weight(a);
                    if (Math.abs(gap - 2 * d) < found.left) { found.left = Math.abs(gap - 2 * d); found.move = { a, b: null, d }; }
                    mine[lo].forEach(b => {
                        const dd = weight(a) - weight(b);
                        if (dd > 0 && Math.abs(gap - 2 * dd) < found.left) { found.left = Math.abs(gap - 2 * dd); found.move = { a, b, d: dd }; }
                    });
                });
                const mv = found.move;
                if (!mv) break;
                mine[hi].splice(mine[hi].indexOf(mv.a), 1); mine[lo].push(mv.a);
                if (mv.b) { mine[lo].splice(mine[lo].indexOf(mv.b), 1); mine[hi].push(mv.b); }
                tot[hi] -= mv.d; tot[lo] += mv.d;
            }
            const rv = people.map((_, i) => base[i] + mine[i].reduce((s, c) => s + (rvu.get(c) as number), 0));
            const sc = [spread(rv), spread(mine.map(m => m.length))];
            if (!best || sc[0] < best.score[0] - 1e-6 || (Math.abs(sc[0] - best.score[0]) <= 1e-6 && sc[1] < best.score[1])) {
                best = { score: sc, mine: mine.map(m => m.slice()) };
            }
        }
        const out: { c: SplitCase; w: TeamMember }[] = [];
        (best as { score: number[]; mine: SplitCase[][] }).mine.forEach((m, i) => m.forEach(c => out.push({ c, w: people[i] })));
        return out;
    }

    // Per-person totals for the record (cdTotals / cdRecordedBatch).
    totals(): Totals {
        const total = this.cases.filter(c => !this.outside(c)).reduce((s, c) => s + c.minutes, 0);
        const shareSum = this.day.team.reduce((s, w) => s + w.share, 0) || 1;
        const raw: { [id: string]: { minutes: number; cases: number; expected: number } } = {};
        this.day.team.forEach(w => { raw[w.id] = { minutes: 0, cases: 0, expected: total * w.share / shareSum }; });
        this.cases.forEach(c => {
            if (c.assigned === null) return;
            if (!raw[c.assigned]) raw[c.assigned] = { minutes: 0, cases: 0, expected: 0 };
            raw[c.assigned].minutes += c.minutes;
            raw[c.assigned].cases++;
        });
        const out: Totals = { minutes: {}, expected: {}, cases: {} };
        Object.keys(raw).forEach(id => {
            out.minutes[id] = Math.round(raw[id].minutes);
            out.expected[id] = Math.round(raw[id].expected * 10) / 10;
            out.cases[id] = raw[id].cases;
        });
        return out;
    }
}

// -- Excel ----------------------------------------------------------------
// The label kept at Cases!A1. By hand (or with the Load case log add-in) the
// list goes over it at A1. The case assignment automation
// (tools/autohotkey/assign-cases.ahk) copies A1 and pastes below it only when
// it finds this label, so it can't paste onto the wrong sheet. Its paste is
// "#RUN <stamp>", the list, then "#END": anything below #END (an earlier,
// longer list) is ignored. The stamp comes back at Assignments!A2, so the
// automation knows the result it copies is this run's (as Split Delnor).
const PASTE_LABEL = 'Paste the case log here, at A1.';
const RUN_MARK = '#RUN', END_MARK = '#END';
const OUT_HEAD = ['Seq', 'Case', 'Pathologist', 'Typed in Epic', 'Minutes', 'Specimens', 'Note'];
// Older versions kept a copy for the case assignment automation (tabled,
// Nov 2026) on this sheet, under this name; removed when found.
const OLD_SHEET = 'Hand-off', OLD_NAME = 'AhkOut';

function sheet(workbook: ExcelScript.Workbook, name: string): ExcelScript.Worksheet {
    const ws = workbook.getWorksheet(name);
    if (!ws) throw new Error('The workbook has no "' + name + '" sheet.');
    return ws;
}
function texts(ws: ExcelScript.Worksheet): string[][] {
    const r = ws.getUsedRange(true);
    return r ? r.getTexts() : [];
}
function api(workbook: ExcelScript.Workbook): { url: string; key: string } {
    const v = sheet(workbook, 'Settings').getRange('B1:B2').getTexts();
    const url = String(v[0][0] || '').trim(), key = String(v[1][0] || '').trim();
    if (!url || !key) throw new Error('Settings!B1 (caseApi address) and B2 (key) must be filled in.');
    return { url, key };
}

async function main(workbook: ExcelScript.Workbook) {
    const cases = sheet(workbook, 'Cases');
    const out = sheet(workbook, 'Assignments'), settings = sheet(workbook, 'Settings');
    const { url, key } = api(workbook);

    // The list on Cases, without the label, the automation's stamp line
    // (near the top) and anything from #END on.
    let raw = texts(cases);
    if (raw.length && String(raw[0][0] || '').trim() === PASTE_LABEL) raw = raw.slice(1);
    let run = '';
    const runAt = raw.findIndex(r => String(r[0] || '').trim().indexOf(RUN_MARK) === 0);
    if (runAt >= 0 && runAt < 5) { run = String(raw[runAt][0]).trim(); raw = raw.slice(runAt + 1); }
    const end = raw.findIndex(r => String(r[0] || '').trim() === END_MARK);
    if (end >= 0) raw = raw.slice(0, end);
    if (!raw.some(r => r.some(c => String(c).trim().length > 0))) {
        cases.getRange('A1').setValue(PASTE_LABEL);
        cases.activate();
        throw new Error('Paste the case log at Cases!A1 first.');
    }
    const lastSig = settings.getRange('B5').getText(), lastKey = settings.getRange('B6').getText();

    // What the split needs, from the app (no PHI goes there). The last
    // record is left out of the balances; it's added back below unless this
    // is the same list again (which replaces it).
    const res = await fetch(url + '?op=day' + (lastKey ? '&skip=' + encodeURIComponent(lastKey) : ''), { headers: { 'X-Key': key } });
    if (!res.ok) throw new Error('caseApi: ' + res.status + ' ' + (await res.text()));
    const day: DayData = await res.json();
    if (!day.team.length) throw new Error('No one is working on ' + day.date + ' in the schedule.');

    const sp = new Splitter(day);
    sp.build(raw);
    const sig = sp.listSig();
    const sameList = sig === lastSig && !!lastKey;
    const back = day.skipped;
    if (!sameList && back) Object.keys(back).forEach(id => { day.balances[id] = (day.balances[id] || 0) + back[id]; });
    sp.distribute();

    // The result: one row per case, in Epic's order.
    const team: { [id: string]: TeamMember } = {};
    day.team.forEach(w => { team[w.id] = w; });
    const rows: (string | number)[][] = [OUT_HEAD.slice()];
    sp.cases.forEach(c => {
        const w = c.assigned !== null ? team[c.assigned] : null;
        const away = sp.outside(c) ? c.preset : null;
        rows.push([c.seq, c.id, w ? w.short : away ? away.short : '', w ? w.epic : away ? away.epic : '', Math.round(c.minutes), c.label,
            [c.note, c.shared].filter(x => x.length > 0).join('; ')]);
    });
    out.getRange().clear(ExcelScript.ClearApplyTo.all);
    out.getRange('H:H').setColumnHidden(false);     // where older versions kept "Split as"
    out.getRange('A3').getResizedRange(rows.length - 1, OUT_HEAD.length - 1).setValues(rows);
    out.getRange('C:C').getDataValidation().clear();    // older versions had a pathologist dropdown here
    out.getRange('A3:G3').getFormat().getFont().setBold(true);
    out.getRange('A2').setValue(run);

    const unassigned = sp.cases.filter(c => c.assigned === null && !sp.outside(c)).length;
    const preset = sp.cases.filter(c => !!c.preset).length;
    const oldName = workbook.getNamedItem(OLD_NAME);
    if (oldName) oldName.delete();
    const oldSheet = workbook.getWorksheet(OLD_SHEET);
    if (oldSheet) oldSheet.delete();

    // Who got what.
    const t = sp.totals();
    const sum: (string | number)[][] = [['Pathologist', 'Service', 'Cases', 'Minutes', 'Fair share']];
    Object.keys(t.minutes).forEach(id => {
        const w = team[id];
        sum.push([w ? w.short : id, w ? w.svc : '', t.cases[id], t.minutes[id], Math.round(t.expected[id])]);
    });
    out.getRange('I3').getResizedRange(sum.length - 1, 4).setValues(sum);
    out.getRange('I3:M3').getFormat().getFont().setBold(true);

    // The record (totals only). The same list again replaces its record.
    let recordKey = '';
    if (!unassigned) {
        const rec = await fetch(url + '?op=record', {
            method: 'POST', headers: { 'X-Key': key, 'Content-Type': 'application/json' },
            body: JSON.stringify({ date: day.date, key: sameList ? lastKey : '', minutes: t.minutes, expected: t.expected, cases: t.cases }),
        });
        if (!rec.ok) throw new Error('caseApi record: ' + rec.status + ' ' + (await rec.text()));
        const got: { key: string } = await rec.json();
        recordKey = got.key;
    }
    settings.getRange('B5:B6').setValues([[sig], [recordKey || (sameList ? lastKey : '')]]);
    cases.getRange().clear(ExcelScript.ClearApplyTo.contents);
    cases.getRange('A1').setValue(PASTE_LABEL);

    const status = sp.cases.length + ' cases split for ' + day.date
        + (preset ? ' (' + preset + ' already assigned in Epic, kept)' : '')
        + (unassigned ? ' - ' + unassigned + ' not assigned (see Note); nothing recorded' : '; recorded')
        + '; ' + new Date().toLocaleTimeString();
    out.getRange('A1').setValue(status);
    out.getRange('A1').getFormat().getFont().setBold(true);
    out.getRange('A:M').getFormat().autofitColumns();
    out.activate();
    out.getRange('A2').select();    // the automation copies from here
    console.log(status);
}
