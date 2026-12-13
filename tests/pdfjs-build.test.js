import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Every file under frontend/src that mentions pdfjs-dist.
function pdfjsImports() {
    const hits = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.(jsx?|mjs)$/.test(entry.name)) {
                for (const m of fs.readFileSync(full, 'utf8').matchAll(/['"](pdfjs-dist[^'"]*)['"]/g)) {
                    hits.push({ file: path.relative(root, full), spec: m[1] });
                }
            }
        }
    };
    walk(path.join(root, 'frontend/src'));
    return hits;
}

// The modern pdf.js 6 build calls Math.sumPrecise when unpacking fonts embedded in a PDF. This
// app's Electron (Chromium 146) lacks it, so pdf.js silently swaps every embedded font for plain
// sans-serif. Only the legacy build (which polyfills it) renders imported slides correctly.
test('the app only loads the legacy pdf.js build', () => {
    const imports = pdfjsImports();
    assert.ok(imports.length > 0, 'expected the Slides page to load pdf.js');
    for (const { file, spec } of imports) {
        assert.match(spec, /^pdfjs-dist\/legacy\//, `${file} loads "${spec}"; use the pdfjs-dist/legacy/ build`);
    }
});

test('the legacy pdf.js worker provides Math.sumPrecise', () => {
    const worker = read('frontend/node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs');
    assert.match(worker, /sumPrecise/, 'legacy worker no longer polyfills Math.sumPrecise; re-check fonts in Electron');
});

test('pdf.js font data is copied into the app build', () => {
    const config = read('frontend/vite.config.js');
    assert.match(config, /standard_fonts/);
    assert.match(config, /cmaps/);
    const panel = read('frontend/src/components/PresentationPanel.jsx');
    assert.match(panel, /standardFontDataUrl/);
    assert.match(panel, /cMapUrl/);
});
