// ========================================================================
// Split Delnor - Office Script for the "Case Assignment" workbook
// (Excel on the web, on the hospital's Office 365).
// ========================================================================
//
// Divides a pasted case list among the Delnor pathologists signed up for
// the day on the app's Delnor sheet. The list stays in its order and is cut
// into one batch per pathologist (cases 1-20, 21-41, ...), the cut points
// placed so the batches' work RVUs are as even as they can be without
// reordering. Only when that leaves a batch more than the slack off an even
// share (a big case in a short list, say) do a few cases change batch,
// fewest first, to bring the RVUs back toward even (the director, Dec 2026).
// The first batch goes to whoever has gone longest without one,
// the next to the next longest, and so on (the director, Nov 2026). Nothing
// else counts: no minutes, case types, services or ahead/behind. Cases stay
// whole.
//
// Sheets: Delnor cases (paste the case list at A2), Delnor assignments (the
// result); both are made if missing. Settings (B1 = caseApi address, B2 =
// key) is the one Split cases uses.
//
// The day and the sign-ups come from the app through caseApi (the same day
// Split cases splits for: today before 3 pm Central, else the next working
// day). Nothing is sent back: Delnor's pathologists aren't in our ahead /
// behind totals. The same list pasted again the same day gives the same
// split. Settings B7 keeps who had the first batch when.
//
// A case's RVU = the CMS work RVU of each billed code x its units, stains
// left out (a line with no code uses its case type's first billing code).
// The reading of the list and caseRvu are copies of split-cases.ts;
// change them together.

interface DTeamMember {
    id: string; name: string; short: string; epic: string; delnor: boolean;
}
interface DCaseType { id: string; name: string; match: string; codes: string[]; }
interface DDayData {
    date: string;
    team: DTeamMember[]; types: DCaseType[];
    constants: { rvu: { [code: string]: number[] }; stainRe: string; addonRe: string; chargeRe: string; accRe: string; };
}
interface DPart { name: string; code: string | null; units: number; type: DCaseType | null; }
interface DCase { key: string; id: string; parts: DPart[]; seq: number; rvu: number; label: string; assigned: string | null; batch: number; home: number; }
interface DChange { gain: number; moves: number; dist: number; x: DCase; to: number; y: DCase | null; }

// How far a batch may sit from an even RVU share before cases leave list
// order to even it: 10% of a share, but never less than 0.75 RVU (about one
// 88305), so a light day isn't reshuffled over a small biopsy.
const EVEN_SLACK_SHARE = 0.1, EVEN_SLACK_MIN = 0.75;
interface DCols { id: number; proto: number; charge: number; }

// -- The rules (pure: no Excel) ------------------------------------------
class DelnorSplitter {
    day: DDayData;
    stainRe: RegExp; addonRe: RegExp; chargeRe: RegExp; accRe: RegExp;
    matchCache: Map<string, DCaseType | null>;
    cases: DCase[];

    constructor(day: DDayData) {
        this.day = day;
        const k = day.constants;
        this.stainRe = new RegExp(k.stainRe);
        this.addonRe = new RegExp(k.addonRe);
        this.chargeRe = new RegExp(k.chargeRe, 'i');
        this.accRe = new RegExp(k.accRe, 'i');
        this.matchCache = new Map<string, DCaseType | null>();
        this.cases = [];
    }

    norm(s: string): string { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
    escapeRe(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    phrases(t: DCaseType): string[] {
        return String(t.match || t.name || '').split(/[;\n]/).map(s => s.trim().toLowerCase()).filter(s => s.length > 0);
    }
    matchType(text: string): DCaseType | null {
        const t = String(text || '').toLowerCase();
        if (!t) return null;
        const hit = this.matchCache.get(t);
        if (hit !== undefined) return hit;
        let best: DCaseType | null = null, bestLen = 0;
        this.day.types.forEach(type => {
            this.phrases(type).forEach(ph => {
                if (ph.length <= bestLen) return;
                const re = new RegExp('(^|[^a-z0-9])' + this.escapeRe(ph) + '($|[^a-z0-9])');
                if (re.test(t)) { best = type; bestLen = ph.length; }
            });
        });
        this.matchCache.set(t, best);
        return best;
    }

    // -- Reading the list (as split-cases.ts) --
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
    guessCols(rows: string[][], hasHeader: boolean): DCols {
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
        return { id, proto, charge };
    }
    rowParts(r: string[], cols: DCols): DPart[] {
        const parts: DPart[] = [];
        const lines = (col: number): string[] => (col >= 0 && r[col]) ? r[col].split('\n').map(l => l.trim()).filter(l => l.length > 0) : [];
        lines(cols.charge).forEach(l => {
            const m = l.match(this.chargeRe);
            if (m) parts.push({ name: m[1].trim() || l, code: m[2], units: parseInt(m[3], 10) || 1, type: null });
            else parts.push({ name: l, code: null, units: 1, type: null });
        });
        const charged = new Set<string>(parts.map(pt => this.norm(pt.name)));
        lines(cols.proto).forEach(l => {
            if (!charged.has(this.norm(l))) { parts.push({ name: l, code: null, units: 1, type: null }); charged.add(this.norm(l)); }
        });
        return parts;
    }

    build(rawRows: string[][]): void {
        const rows = this.dropTitleRows(this.cleanRows(rawRows));
        this.cases = [];
        if (!rows.length) return;
        const hasHeader = this.looksLikeHeader(rows);
        const cols = this.guessCols(rows, hasHeader);
        if (cols.proto < 0 && cols.charge < 0) throw new Error('No specimen or charge column found in the pasted list.');
        interface Group { key: string; id: string; parts: DPart[]; }
        const groups = new Map<string, Group>();
        (hasHeader ? rows.slice(1) : rows).forEach((r, i) => {
            const id = cols.id >= 0 ? r[cols.id].split('\n')[0] : '';
            const key = id ? 'id:' + id.toUpperCase() : 'row:' + i;
            if (!groups.has(key)) groups.set(key, { key, id: id || '', parts: [] });
            const g = groups.get(key) as Group;
            this.rowParts(r, cols).forEach(pt => g.parts.push(pt));
        });
        groups.forEach(g => {
            if (!g.parts.length) return;
            g.parts.forEach(pt => {
                pt.type = pt.code && (this.stainRe.test(pt.code) || this.addonRe.test(pt.code)) ? null : this.matchType(pt.name);
            });
            const c: DCase = { key: g.key, id: g.id, parts: g.parts, seq: 0, rvu: 0, label: '', assigned: null, batch: 0, home: 0 };
            c.rvu = Math.round(this.caseRvu(c) * 100) / 100;
            const labels: string[] = [];
            g.parts.forEach(pt => {
                if (pt.code && this.stainRe.test(pt.code)) return;
                const l = pt.type ? pt.type.name : pt.name;
                if (labels.indexOf(l) < 0) labels.push(l);
            });
            c.label = labels.join(' + ') || g.parts[0].name;
            this.cases.push(c);
        });
        this.cases.forEach((c, i) => { c.seq = i + 1; });
    }

    caseRvu(c: DCase): number {
        const rvu = this.day.constants.rvu;
        return c.parts.reduce((s, pt) => {
            if (pt.code && this.stainRe.test(pt.code)) return s;
            const code = pt.code || (pt.type && pt.type.codes.length ? pt.type.codes[0] : null);
            const r = code ? rvu[code] : null;
            return s + (r ? r[0] * Math.max(1, pt.units || 1) : 0);
        }, 0);
    }

    // The cut points: n consecutive batches whose RVUs are closest to an
    // even share (least sum of squared differences; on a tie, the more even
    // case counts). Exact, by dynamic programming over the cut positions.
    // Returns where each batch starts (an index into the cases).
    cuts(n: number): number[] {
        const N = this.cases.length;
        const pre = [0];
        this.cases.forEach(c => pre.push(pre[pre.length - 1] + c.rvu));
        const mean = pre[N] / n, meanCount = N / n;
        const cost = (i: number, j: number) => Math.pow(pre[j] - pre[i] - mean, 2) + 1e-6 * Math.pow(j - i - meanCount, 2);
        // best[g][j]: cases 0..j-1 in g batches; from[g][j]: where the last one starts.
        const best: number[][] = [], from: number[][] = [];
        for (let g = 0; g <= n; g++) { best.push(new Array(N + 1).fill(Infinity)); from.push(new Array(N + 1).fill(0)); }
        best[0][0] = 0;
        for (let g = 1; g <= n; g++) {
            for (let j = 0; j <= N; j++) {
                for (let i = 0; i <= j; i++) {
                    if (best[g - 1][i] === Infinity) continue;
                    const v = best[g - 1][i] + cost(i, j);
                    if (v < best[g][j] - 1e-12) { best[g][j] = v; from[g][j] = i; }
                }
            }
        }
        const starts: number[] = new Array(n).fill(0);
        let j = N;
        for (let g = n; g >= 1; g--) { starts[g - 1] = from[g][j]; j = from[g][j]; }
        return starts;
    }

    // Out of list order only where the cuts leave a batch more than the slack
    // off an even share: one step at a time, move a case from a heavier batch
    // to a lighter one, or swap a case for a smaller one, whichever brings the
    // batches closest to even; equal choices go to fewer cases out of order,
    // then to the case nearest the other batch's stretch of the list. Stops
    // once every batch is within the slack, or when no step helps (a case
    // bigger than a share stays put). Returns how many cases changed batch.
    even(n: number): number {
        const N = this.cases.length;
        if (n < 2 || !N) return 0;
        const mean = this.cases.reduce((s, c) => s + c.rvu, 0) / n;
        const slack = Math.max(EVEN_SLACK_SHARE * mean, EVEN_SLACK_MIN);
        const lo: number[] = new Array(n).fill(N), hi: number[] = new Array(n).fill(-1);
        this.cases.forEach((c, i) => {
            lo[c.home - 1] = Math.min(lo[c.home - 1], i);
            hi[c.home - 1] = Math.max(hi[c.home - 1], i);
        });
        const away = (i: number, b: number) => lo[b - 1] > hi[b - 1] ? 0
            : i < lo[b - 1] ? lo[b - 1] - i : i > hi[b - 1] ? i - hi[b - 1] : 0;
        const off = (c: DCase, b: number) => b === c.home ? 0 : 1;
        const sq = (t: number) => (t - mean) * (t - mean);
        const tot: number[] = new Array(n).fill(0);
        this.cases.forEach(c => { tot[c.batch - 1] += c.rvu; });
        for (let step = 0; step < 2 * N; step++) {
            if (tot.every(t => Math.abs(t - mean) <= slack + 1e-9)) break;
            const pick: { c: DChange | null } = { c: null };
            const consider = (ch: DChange) => {
                if (ch.gain <= 1e-9) return;
                const b = pick.c;
                if (!b || ch.gain > b.gain + 1e-9 || (Math.abs(ch.gain - b.gain) <= 1e-9
                    && (ch.moves < b.moves || (ch.moves === b.moves && ch.dist < b.dist)))) pick.c = ch;
            };
            this.cases.forEach((x, i) => {
                const a = x.batch;
                for (let b = 1; b <= n; b++) {
                    if (b === a || tot[a - 1] <= tot[b - 1]) continue;
                    const before = sq(tot[a - 1]) + sq(tot[b - 1]);
                    const gainOf = (d: number) => before - sq(tot[a - 1] - d) - sq(tot[b - 1] + d);
                    consider({ gain: gainOf(x.rvu), moves: off(x, b) - off(x, a), dist: away(i, b), x, to: b, y: null });
                    this.cases.forEach((y, j) => {
                        if (y.batch !== b || y.rvu >= x.rvu) return;
                        consider({
                            gain: gainOf(x.rvu - y.rvu), moves: off(x, b) + off(y, a) - off(x, a) - off(y, b),
                            dist: away(i, b) + away(j, a), x, to: b, y
                        });
                    });
                }
            });
            const ch = pick.c;
            if (!ch) break;
            const from = ch.x.batch;
            tot[from - 1] -= ch.x.rvu; tot[ch.to - 1] += ch.x.rvu; ch.x.batch = ch.to;
            if (ch.y) { tot[ch.to - 1] -= ch.y.rvu; tot[from - 1] += ch.y.rvu; ch.y.batch = from; }
        }
        return this.cases.filter(c => c.batch !== c.home).length;
    }

    // Batches go out by who has waited longest for a first batch: never had
    // one first, then the oldest date; a tie goes alphabetically. So whoever
    // had it last time goes last, whoever signs up. `last` is each person's
    // last day with the first batch before this day (see FirstLog).
    // Returns the people in batch order and how many cases left list order.
    deal(people: DTeamMember[], last: { [id: string]: string }): { order: DTeamMember[]; moved: number } {
        const order = people.slice().sort((a, b) => {
            const la = last[a.id] || '', lb = last[b.id] || '';
            if (la !== lb) return la < lb ? -1 : 1;
            return a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);
        });
        const n = order.length;
        const starts = this.cuts(n);
        this.cases.forEach((c, i) => {
            let k = 0;
            while (k + 1 < n && i >= starts[k + 1]) k++;
            c.batch = c.home = k + 1;
        });
        const moved = this.even(n);
        this.cases.forEach(c => { c.assigned = order[c.batch - 1].id; });
        return { order, moved };
    }
}

// Who had the first batch when, kept in one Settings cell as
// "id=date/previous date;..." (person ids from the app, no names). The
// previous date lets the same day be split again (a re-paste, or different
// sign-ups) without counting that day twice.
class FirstLog {
    log: { [id: string]: { date: string; prev: string } };
    constructor(text: string) {
        this.log = {};
        String(text || '').split(';').forEach(item => {
            const m = /^\s*([^=;\s]+)=(\d{4}-\d{2}-\d{2})?(?:\/(\d{4}-\d{2}-\d{2}))?\s*$/.exec(item);
            if (m) this.log[m[1]] = { date: m[2] || '', prev: m[3] || '' };
        });
    }
    // Each person's last first-batch day before `day`.
    before(day: string): { [id: string]: string } {
        const out: { [id: string]: string } = {};
        Object.keys(this.log).forEach(id => {
            const e = this.log[id];
            const d = e.date && e.date < day ? e.date : (e.prev && e.prev < day ? e.prev : '');
            if (d) out[id] = d;
        });
        return out;
    }
    // `firstId` had the first batch on `day`; anyone else marked for that
    // day (an earlier split of it) goes back to their previous date.
    record(day: string, firstId: string): void {
        Object.keys(this.log).forEach(id => {
            const e = this.log[id];
            if (id !== firstId && e.date === day) { e.date = e.prev; e.prev = ''; }
        });
        const e = this.log[firstId] || { date: '', prev: '' };
        if (e.date !== day) { e.prev = e.date && e.date < day ? e.date : e.prev; e.date = day; }
        this.log[firstId] = e;
    }
    text(): string {
        return Object.keys(this.log).sort().filter(id => this.log[id].date)
            .map(id => id + '=' + this.log[id].date + (this.log[id].prev ? '/' + this.log[id].prev : '')).join(';');
    }
}

// -- Excel ----------------------------------------------------------------
const PASTE_SHEET = 'Delnor cases', RESULT_SHEET = 'Delnor assignments';
const D_HEAD = ['Seq', 'Case', 'Batch', 'Pathologist', 'Typed in Epic', 'RVU', 'Specimens', 'Note'];
// The label kept at Delnor cases!A1; the list goes below it, at A2. The
// Delnor assignment automation (tools/autohotkey/assign-delnor.ahk) copies
// A1 and pastes only when it finds this label, so it can't paste onto the
// wrong sheet. Its paste is "#RUN <stamp>", the list, then "#END": anything
// below #END (an earlier, longer list) is ignored, so nothing needs clearing
// first. The stamp comes back at Delnor assignments!A2, so the automation
// knows the result it copies is this run's.
const PASTE_LABEL = 'Paste the Delnor case list at A2, below this line.';
const RUN_MARK = '#RUN', END_MARK = '#END';

async function main(workbook: ExcelScript.Workbook) {
    let paste = workbook.getWorksheet(PASTE_SHEET);
    if (!paste) paste = workbook.addWorksheet(PASTE_SHEET);
    let out = workbook.getWorksheet(RESULT_SHEET);
    if (!out) out = workbook.addWorksheet(RESULT_SHEET);
    const settings = workbook.getWorksheet('Settings');
    if (!settings) throw new Error('The workbook has no "Settings" sheet.');
    const v = settings.getRange('B1:B2').getTexts();
    const url = String(v[0][0] || '').trim(), key = String(v[1][0] || '').trim();
    if (!url || !key) throw new Error('Settings!B1 (caseApi address) and B2 (key) must be filled in.');

    const used = paste.getUsedRange(true);
    let raw: string[][] = used ? used.getTexts() : [];
    const first = (r: string[][]) => (r.length ? String(r[0][0] || '').trim() : '');
    if (first(raw) === PASTE_LABEL) raw = raw.slice(1);
    // The automation's stamp line: near the top, maybe after blank rows.
    let run = '';
    const runAt = raw.findIndex(r => String(r[0] || '').trim().indexOf(RUN_MARK) === 0);
    if (runAt >= 0 && runAt < 5) { run = String(raw[runAt][0]).trim(); raw = raw.slice(runAt + 1); }
    const end = raw.findIndex(r => String(r[0] || '').trim() === END_MARK);
    if (end >= 0) raw = raw.slice(0, end);
    if (!raw.some(r => r.some(c => String(c).trim().length > 0))) {
        paste.getRange('A1').setValue(PASTE_LABEL);
        paste.activate();
        throw new Error('Paste the case list at "' + PASTE_SHEET + '"!A2 first.');
    }

    // The day and who signed up for it (from the app's Delnor sheet).
    const res = await fetch(url + '?op=day', { headers: { 'X-Key': key } });
    if (!res.ok) throw new Error('caseApi: ' + res.status + ' ' + (await res.text()));
    const day: DDayData = await res.json();
    const people = day.team.filter(w => w.delnor);
    if (!people.length) throw new Error('No Delnor pathologists are signed up for ' + day.date + ' on the app\'s Delnor sheet.');

    const sp = new DelnorSplitter(day);
    sp.build(raw);
    if (!sp.cases.length) throw new Error('No cases found in the pasted list.');
    // The first batch goes to whoever has waited longest for one.
    const firsts = new FirstLog(settings.getRange('B7').getText());
    const dealt = sp.deal(people, firsts.before(day.date));
    const order = dealt.order;
    firsts.record(day.date, order[0].id);

    const byId: { [id: string]: DTeamMember } = {};
    people.forEach(w => { byId[w.id] = w; });
    const rows: (string | number)[][] = [D_HEAD.slice()];
    sp.cases.forEach(c => {
        const w = c.assigned !== null ? byId[c.assigned] : null;
        rows.push([c.seq, c.id, c.batch, w ? w.short : '', w ? w.epic : '', c.rvu, c.label,
            [c.rvu > 0 ? '' : 'No RVU for its codes - counted as 0',
                c.batch !== c.home ? 'Out of list order (batch ' + c.batch + ', not ' + c.home + ') to even the RVUs' : '']
                .filter(t => t.length > 0).join('; ')]);
    });
    out.getRange().clear(ExcelScript.ClearApplyTo.all);
    out.getRange('A3').getResizedRange(rows.length - 1, D_HEAD.length - 1).setValues(rows);
    out.getRange('A3:H3').getFormat().getFont().setBold(true);
    out.getRange('A2').setValue(run);

    // Who got what.
    const sum: (string | number)[][] = [['Batch', 'Pathologist', 'Seq', 'Cases', 'RVU']];
    order.forEach((w, k) => {
        const mine = sp.cases.filter(c => c.batch === k + 1);
        // "1 to 32", not "1-32": Excel turns that into a date (Jan-32).
        // A batch with cases out of order lists its runs: "1 to 10, 12".
        const runs: string[] = [];
        mine.forEach((c, i) => {
            if (i > 0 && c.seq === mine[i - 1].seq + 1) return;
            let e = i;
            while (e + 1 < mine.length && mine[e + 1].seq === mine[e].seq + 1) e++;
            runs.push(e === i ? String(c.seq) : c.seq + ' to ' + mine[e].seq);
        });
        const seqs = runs.join(', ');
        sum.push([k + 1, w.short, seqs, mine.length, Math.round(mine.reduce((s, c) => s + c.rvu, 0) * 100) / 100]);
    });
    out.getRange('J3').getResizedRange(sum.length - 1, 4).setValues(sum);
    out.getRange('J3:N3').getFormat().getFont().setBold(true);
    // (Row 8 held an earlier version's rotation number.)
    settings.getRange('A7:B8').setValues([['Delnor first batches (kept by Split Delnor)', firsts.text()], ['', '']]);

    paste.getRange().clear(ExcelScript.ClearApplyTo.contents);
    paste.getRange('A1').setValue(PASTE_LABEL);
    const status = sp.cases.length + ' cases split among ' + people.length + ' Delnor pathologists for ' + day.date
        + ' in list order, batches even by RVU'
        + (dealt.moved ? ' (' + dealt.moved + ' case' + (dealt.moved === 1 ? '' : 's') + ' out of order to even them)' : '')
        + '; ' + order[0].short + ' has the first batch; ' + new Date().toLocaleTimeString();
    out.getRange('A1').setValue(status);
    out.getRange('A1').getFormat().getFont().setBold(true);
    out.getRange('A:N').getFormat().autofitColumns();
    out.activate();
    out.getRange('A2').select();    // the automation copies from here
    console.log(status);
}
