import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import {
    convertPresentationToPdf,
    convertWithKeynote,
    detectPresentationSource,
    fetchGoogleSlidesPdf,
    googleSlidesIdFromUrl,
    ImportError
} from '../presentation_import.js';

const fakePdf = Buffer.from('%PDF-1.7 fake');

const response = (status, { headers = {}, body = fakePdf } = {}) => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body: { cancel: async () => {} },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
});

test('googleSlidesIdFromUrl reads edit, present, published and iframe links', () => {
    assert.equal(googleSlidesIdFromUrl('https://docs.google.com/presentation/d/abc123DEF_-xyz/edit#slide=id.p'), 'abc123DEF_-xyz');
    assert.equal(googleSlidesIdFromUrl('https://docs.google.com/presentation/d/e/2PACX-1vQabc/pub?start=false'), 'e/2PACX-1vQabc');
    assert.equal(googleSlidesIdFromUrl('<iframe src="https://docs.google.com/presentation/d/xyz987654321/embed"></iframe>'), 'xyz987654321');
    assert.equal(googleSlidesIdFromUrl('https://www.canva.com/design/abc/view'), '');
});

test('convertPresentationToPdf rejects files that are not presentations', async () => {
    await assert.rejects(() => convertPresentationToPdf(Buffer.from('x'), 'notes.txt', { converters: [] }), (err) => err instanceof ImportError && err.status === 400);
});

test('convertPresentationToPdf explains what to install when no converter exists', async () => {
    await assert.rejects(
        () => convertPresentationToPdf(Buffer.from('x'), 'deck.pptx', { converters: [], platform: 'darwin' }),
        (err) => err.status === 501 && /Keynote/.test(err.message)
    );
});

test('convertPresentationToPdf falls back to the next converter and cleans up', async () => {
    let workDirSeen = '';
    const converters = [
        { name: 'Broken', run: async () => { throw new Error('nope'); } },
        {
            name: 'Working',
            run: async (_execFile, input, workDir) => {
                workDirSeen = workDir;
                assert.match(path.basename(input), /^deck-[0-9a-f]+\.pptx$/);
                await fs.writeFile(path.join(workDir, 'out.pdf'), fakePdf);
            }
        }
    ];
    const result = await convertPresentationToPdf(Buffer.from('pptx bytes'), 'Sunday Service.pptx', { converters });
    assert.equal(result.converter, 'Working');
    assert.deepEqual(result.pdf, fakePdf);
    // Temp files are removed in the background; give it a tick.
    await new Promise(resolve => setTimeout(resolve, 50));
    await assert.rejects(() => fs.access(workDirSeen));
});

test('convertPresentationToPdf reports a failure when every converter fails', async () => {
    const converters = [{ name: 'Keynote', run: async () => { throw new Error('boom'); } }];
    await assert.rejects(
        () => convertPresentationToPdf(Buffer.from('x'), 'deck.key', { converters }),
        (err) => err.status === 422 && /save it as a PDF/.test(err.message)
    );
});

test('fetchGoogleSlidesPdf follows Google redirects and returns the PDF', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (calls.length === 1) return response(307, { headers: { location: 'https://doc-0g-0s-docs.googleusercontent.com/export/abc' } });
        return response(200, { headers: { 'content-type': 'application/pdf' } });
    };
    const pdf = await fetchGoogleSlidesPdf('abcdefghij123', { fetchImpl });
    assert.deepEqual(pdf, fakePdf);
    assert.equal(calls[0], 'https://docs.google.com/presentation/d/abcdefghij123/export/pdf');
});

test('fetchGoogleSlidesPdf refuses redirects that leave Google', async () => {
    const fetchImpl = async () => response(302, { headers: { location: 'http://192.168.1.10/admin' } });
    await assert.rejects(() => fetchGoogleSlidesPdf('abcdefghij123', { fetchImpl }), (err) => err.status === 502);
});

test('fetchGoogleSlidesPdf explains sharing when the deck is private', async () => {
    const toLogin = async () => response(302, { headers: { location: 'https://accounts.google.com/ServiceLogin?continue=x' } });
    await assert.rejects(() => fetchGoogleSlidesPdf('abcdefghij123', { fetchImpl: toLogin }), (err) => err.status === 403 && /Anyone with the link/.test(err.message));

    const htmlPage = async () => response(200, { headers: { 'content-type': 'text/html' } });
    await assert.rejects(() => fetchGoogleSlidesPdf('abcdefghij123', { fetchImpl: htmlPage }), (err) => err.status === 403);
});

test('fetchGoogleSlidesPdf rejects ids that are not Google Slides ids', async () => {
    await assert.rejects(() => fetchGoogleSlidesPdf('../../etc', { fetchImpl: async () => response(200) }), (err) => err.status === 400);
});

// Fake execFile for osascript / open: Keynote starts closed, takes two polls to answer, then
// converts. Records every command so the launch → wait → export → quit order can be checked.
const fakeKeynote = ({ readyAfterPolls = 2, exportFailures = 0 } = {}) => {
    const calls = [];
    let polls = 0;
    let launched = false;
    let exportsLeftToFail = exportFailures;
    const execFile = (file, args, _opts, cb) => {
        const script = args.includes('-e') ? args[args.indexOf('-e') + 1] : '';
        calls.push(file === 'open' ? 'launch' : script.includes('is running') ? 'is-running' : script.includes('count documents') ? 'poll' : script.includes('export theDoc') ? 'export' : script.includes('quit') ? 'quit' : 'other');
        const fail = (msg) => cb(Object.assign(new Error(msg), { stderr: msg }), '', msg);
        if (script.includes('is running')) return cb(null, launched ? 'true\n' : 'false\n', '');
        if (file === 'open') {
            launched = true;
            return cb(null, '', '');
        }
        if (script.includes('count documents')) {
            polls += 1;
            return polls > readyAfterPolls ? cb(null, '0\n', '') : fail('execution error: Keynote got an error: Application isn’t running. (-600)');
        }
        if (script.includes('export theDoc')) {
            if (exportsLeftToFail > 0) {
                exportsLeftToFail -= 1;
                return fail('execution error: Keynote got an error: Connection is invalid. (-609)');
            }
            fs.writeFile(args[args.length - 1], fakePdf).then(() => cb(null, '', ''));
            return undefined;
        }
        return cb(null, '', '');
    };
    return { execFile, calls };
};

test('convertWithKeynote launches Keynote, waits until it answers, exports, then quits it', async () => {
    const dir = await fs.mkdtemp(path.join((await import('os')).tmpdir(), 'bc-kn-'));
    const { execFile, calls } = fakeKeynote({ readyAfterPolls: 2 });
    await convertWithKeynote(execFile, path.join(dir, 'deck.pptx'), dir, { pollMs: 1, retryDelayMs: 1 });
    assert.deepEqual(calls, ['is-running', 'launch', 'poll', 'is-running', 'poll', 'is-running', 'poll', 'export', 'quit']);
    assert.equal(calls.filter(c => c === 'launch').length, 1);
    assert.deepEqual(await fs.readFile(path.join(dir, 'out.pdf')), fakePdf);
    await fs.rm(dir, { recursive: true, force: true });
});

test('convertWithKeynote retries an export that hits a start-up error', async () => {
    const dir = await fs.mkdtemp(path.join((await import('os')).tmpdir(), 'bc-kn-'));
    const { execFile, calls } = fakeKeynote({ readyAfterPolls: 0, exportFailures: 1 });
    await convertWithKeynote(execFile, path.join(dir, 'deck.pptx'), dir, { pollMs: 1, retryDelayMs: 1 });
    assert.equal(calls.filter(c => c === 'export').length, 2);
    assert.equal(calls.at(-1), 'quit');
    await fs.rm(dir, { recursive: true, force: true });
});

// Minimal one-entry zip (stored, no compression), enough for detectPresentationSource.
const zipWith = (name, text) => {
    const data = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(0, 42);
    const cdOffset = local.length + nameBuf.length + data.length;
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(central.length + nameBuf.length, 12); eocd.writeUInt32LE(cdOffset, 16);
    return Buffer.concat([local, nameBuf, data, central, nameBuf, eocd]);
};

test('detectPresentationSource spots a .pptx exported from Google Slides', () => {
    const google = zipWith('ppt/slides/slide1.xml', '<p:sp><p:nvSpPr><p:cNvPr id="27" name="Google Shape;27;p8"/></p:nvSpPr></p:sp>');
    const powerpoint = zipWith('ppt/slides/slide1.xml', '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/></p:nvSpPr></p:sp>');
    assert.equal(detectPresentationSource(google, 'Sunday.pptx'), 'google-slides');
    assert.equal(detectPresentationSource(powerpoint, 'Sunday.pptx'), '');
    assert.equal(detectPresentationSource(google, 'Sunday.key'), '');
    assert.equal(detectPresentationSource(Buffer.from('not a zip'), 'Sunday.pptx'), '');
});
