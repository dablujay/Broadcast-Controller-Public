import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import {
    convertPresentationToPdf,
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
